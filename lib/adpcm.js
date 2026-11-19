/**
 * IMA/DVI ADPCM 解码器（IMA ADPCM 4 bit，mono）。
 *
 * ATVV 语音流用这套编码：每帧 N 字节压缩数据展开成 2N 个 16 bit 采样，
 * predictor 与 stepIndex **跨帧连续**，不能每帧重置——否则波形会出现周期性的
 * 爆音，识别率显著下降。
 *
 * 这段实现照 Android TV Voice Service / Apple ATVV 的规范写：
 *   step        = STEP_TABLE[stepIndex]
 *   difference  = step >> 3
 *   difference += (nibble & 1) ? step >> 2 : 0
 *   difference += (nibble & 2) ? step >> 1 : 0
 *   difference += (nibble & 4) ? step      : 0
 *   predictor  += (nibble & 8) ? -difference : difference
 *   stepIndex  += INDEX_TABLE[nibble & 7]
 * 两者都夹在合法范围内。
 */

const STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
  34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130,
  143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449,
  494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411,
  1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026,
  4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
  27086, 29794, 32767,
]

const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8]

export class ImaAdpcmDecoder {
  constructor() {
    this.predictor = 0
    this.stepIndex = 0
  }

  reset(predictor = 0, stepIndex = 0) {
    this.predictor = clamp(predictor, -32768, 32767)
    this.stepIndex = clamp(stepIndex, 0, 88)
  }

  /** @param {Uint8Array} data 压缩数据 @returns {Int16Array} PCM 采样 */
  decode(data) {
    const out = new Int16Array(data.length * 2)
    let p = this.predictor
    let si = this.stepIndex
    let o = 0
    for (let i = 0; i < data.length; i += 1) {
      const byte = data[i]
      for (const nibble of [byte >> 4, byte & 0x0f]) {
        const step = STEP_TABLE[si]
        let diff = step >> 3
        if (nibble & 1) diff += step >> 2
        if (nibble & 2) diff += step >> 1
        if (nibble & 4) diff += step
        p += nibble & 8 ? -diff : diff
        if (p > 32767) p = 32767
        else if (p < -32768) p = -32768
        si += INDEX_TABLE[nibble & 7]
        if (si < 0) si = 0
        else if (si > 88) si = 88
        out[o] = p
        o += 1
      }
    }
    this.predictor = p
    this.stepIndex = si
    return out
  }
}

/**
 * 帧切分器：把连续到达的 notify 数据切成固定长度的帧。
 * 设备每帧长度由 ATVV capabilities 的 frameSize 给出（小米 ARN9/RC003 是 120）。
 */
export class FrameSplitter {
  constructor(frameSize) {
    this.frameSize = frameSize > 0 ? frameSize : 120
    this.pending = new Uint8Array(0)
  }

  setFrameSize(size) {
    if (size > 0) this.frameSize = size
  }

  reset() {
    this.pending = new Uint8Array(0)
  }

  /** @param {Uint8Array} chunk @returns {Uint8Array[]} 完整帧 */
  push(chunk) {
    const merged = new Uint8Array(this.pending.length + chunk.length)
    merged.set(this.pending, 0)
    merged.set(chunk, this.pending.length)
    const frames = []
    let offset = 0
    while (merged.length - offset >= this.frameSize) {
      frames.push(merged.subarray(offset, offset + this.frameSize))
      offset += this.frameSize
    }
    this.pending = merged.subarray(offset)
    return frames
  }
}

/**
 * 3 点平滑 + **自适应**归一化。
 *
 * 为什么不再用固定 +3 dB：实测多段录音峰值顶到 32767（削波 8–52 个采样），
 * 削顶会削掉辅音的高频成分，识别器就把「提速」听成「提诉」、「老版本」听成「老婆本」。
 * 改成先平滑、再按整段峰值缩放到目标电平，既不削波也不浪费动态范围。
 *
 * @param {Int16Array} samples
 * @param {number} targetPeak 目标峰值占满量程的比例（0–1）
 */
export function shapePcm(samples, targetPeak = 0.9) {
  const n = samples.length
  if (n === 0) return new Int16Array(0)

  // 1) 3 点平滑，抑制 ADPCM 高频量化噪声
  const smooth = new Int16Array(n)
  for (let i = 0; i < n; i += 1) {
    let v = samples[i]
    if (i > 0 && i < n - 1) {
      v = (samples[i - 1] + 2 * samples[i] + samples[i + 1]) >> 2
    }
    smooth[i] = v
  }

  // 2) 找峰值与 RMS：静音段不该被放大成一堆噪声
  let peak = 0
  let sumSq = 0
  for (let i = 0; i < n; i += 1) {
    const a = Math.abs(smooth[i])
    if (a > peak) peak = a
    sumSq += smooth[i] * smooth[i]
  }
  if (peak === 0) return smooth
  const rms = Math.sqrt(sumSq / n)

  // 峰值已经接近满量程、但整体很轻（RMS 低）时，说明是偶发爆音顶住了峰值，
  // 这时按 RMS 抬升更安全；否则按峰值归一化。
  const peakLimit = 32767 * Math.min(Math.max(targetPeak, 0.1), 1)
  let gain = peakLimit / peak
  const rmsTarget = 32767 * 0.06            // 约 -24 dBFS，语音识别的舒适区
  if (peak > peakLimit * 0.98 && rms > 0) {
    const rmsGain = rmsTarget / rms
    if (rmsGain > 1 && peak * rmsGain <= 32767) gain = rmsGain
  }
  if (gain > 8) gain = 8                    // 上限 +18 dB，避免把底噪拉爆
  if (gain < 0.2) gain = 0.2

  const out = new Int16Array(n)
  for (let i = 0; i < n; i += 1) {
    const scaled = Math.round(smooth[i] * gain)
    out[i] = scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled
  }
  return out
}

/**
 * 能量 VAD：裁掉首尾的静音/底噪。
 *
 * 遥控器按下后到开口之间通常有 200–600 ms 的空档，松手后也有尾巴。识别器对
 * 首尾噪声很敏感（容易吐出「嗯」「啊」或者把静音段幻听成词），裁掉能明显减少
 * 这类脏输出，也缩短推理时间。
 *
 * @param {Int16Array} samples 16 kHz mono
 * @param {object} [options]
 * @param {number} [options.frameMs] 分析窗长
 * @param {number} [options.padMs] 保留多少余量，避免削掉字头
 * @param {number} [options.relThreshold] 阈值 = 峰值 * relThreshold
 * @returns {Int16Array}
 */
export function trimSilence(samples, { frameMs = 20, padMs = 120, relThreshold = 0.06 } = {}) {
  const n = samples.length
  const win = Math.max(1, Math.round((16000 * frameMs) / 1000))
  const pad = Math.round((16000 * padMs) / 1000)
  if (n < win * 3) return samples

  const frames = Math.floor(n / win)
  const energy = new Float64Array(frames)
  let peak = 0
  for (let f = 0; f < frames; f += 1) {
    let sum = 0
    for (let i = f * win; i < (f + 1) * win; i += 1) sum += samples[i] * samples[i]
    const rms = Math.sqrt(sum / win)
    energy[f] = rms
    if (rms > peak) peak = rms
  }
  if (peak === 0) return samples

  const threshold = peak * relThreshold
  let first = -1
  let last = -1
  for (let f = 0; f < frames; f += 1) {
    if (energy[f] >= threshold) { first = f; break }
  }
  for (let f = frames - 1; f >= 0; f -= 1) {
    if (energy[f] >= threshold) { last = f; break }
  }
  if (first < 0 || last < first) return samples

  const start = Math.max(0, first * win - pad)
  const end = Math.min(n, (last + 1) * win + pad)
  if (end - start < win * 3) return samples          // 太短就不裁，避免误伤
  if (start === 0 && end === n) return samples
  return samples.subarray(start, end)
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}
