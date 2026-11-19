#!/usr/bin/env python3
"""
识别 CLI，配合插件的 externalAsrCommand 使用。

用法：
    python3 paraformer-cli.py <speech.wav>

环境变量：
    PF_DIR        模型目录，默认 ~/models/paraformer-zh
    PF_HOTWORDS   热词文件路径；存在时自动切到 modified_beam_search
    PF_HOTWORD_SCORE  热词权重，默认 1.5
    PF_ENGINE     paraformer（默认）| sensevoice
    SV_DIR        SenseVoice 模型目录，默认 ~/.dsh/models/sensevoice-onnx

热词文件格式：一行一个词或短语，例如

    dsh
    ATVV
    paraformer

依赖：pip install sherpa-onnx numpy
"""
import os
import sys


def build_recognizer(pf_dir, sv_dir, hotwords, score):
    import sherpa_onnx

    engine = os.environ.get("PF_ENGINE", "paraformer").lower()
    tokens_pf = os.path.join(pf_dir, "tokens.txt")
    model_pf = os.path.join(pf_dir, "model.int8.onnx")

    if engine == "sensevoice":
        sv_model = os.path.join(sv_dir, "model.int8.onnx")
        sv_tokens = os.path.join(sv_dir, "tokens.txt")
        if not (os.path.exists(sv_model) and os.path.exists(sv_tokens)):
            sys.exit(f"找不到 SenseVoice 模型: {sv_dir}")
        # SenseVoice 的热词走 hr_lexicon，格式与 paraformer 的 hotwords 不同，这里只用 ITN
        return sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=sv_model, tokens=sv_tokens, num_threads=2,
            sample_rate=16000, feature_dim=80,
            decoding_method="greedy_search", language="zh", use_itn=True,
        )

    if not (os.path.exists(model_pf) and os.path.exists(tokens_pf)):
        sys.exit(f"找不到 Paraformer 模型: {pf_dir}")

    kwargs = dict(
        paraformer=model_pf, tokens=tokens_pf, num_threads=2,
        sample_rate=16000, feature_dim=80,
    )
    if hotwords and os.path.exists(hotwords):
        # 热词只在 modified_beam_search 下生效
        kwargs["decoding_method"] = "modified_beam_search"
        kwargs["hotwords_file"] = hotwords
        kwargs["hotwords_score"] = score
    else:
        kwargs["decoding_method"] = "greedy_search"
    return sherpa_onnx.OfflineRecognizer.from_paraformer(**kwargs)


def main():
    if len(sys.argv) < 2:
        sys.exit("用法: python3 paraformer-cli.py <speech.wav>")
    wav = sys.argv[-1]

    pf_dir = os.environ.get("PF_DIR", os.path.expanduser("~/models/paraformer-zh"))
    sv_dir = os.environ.get("SV_DIR", os.path.expanduser("~/.dsh/models/sensevoice-onnx"))
    hotwords = os.environ.get("PF_HOTWORDS", "").strip()
    score = float(os.environ.get("PF_HOTWORD_SCORE", "1.5"))

    import wave
    import numpy as np

    with wave.open(wav) as w:
        rate = w.getframerate()
        frames = w.readframes(w.getnframes())
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if rate != 16000:
        idx = (np.arange(int(len(audio) * 16000 / rate)) * rate / 16000).astype(int)
        audio = audio[np.clip(idx, 0, len(audio) - 1)]

    recognizer = build_recognizer(pf_dir, sv_dir, hotwords, score)
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, audio)
    recognizer.decode_stream(stream)
    print(stream.result.text.strip())


if __name__ == "__main__":
    main()
