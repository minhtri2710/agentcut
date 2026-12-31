// The helper of separate_audio's optional voice model (Mel-Band RoFormer): PyTorch, in an environment uv builds for this model alone (the default
// helper in vision-py.ts has neither). It shares that helper's prelude (the stop channel and the children it kills) and its model check.
import { FIRST_PTS } from "./ffinput.ts";
import { HELPER_PRELUDE, HELPER_PROGRESS, HELPER_VERIFY } from "./vision-py.ts";

/** Python of the environment: the packages below were resolved and run with it. */
export const ROFORMER_PYTHON = "3.12";
/** torch 2.16.0's CPU wheel on Linux: PyPI's own Linux torch pulls several GB of CUDA libraries. */
const linuxTorch = (arch: string, sha256: string) =>
  `torch @ https://download-r2.pytorch.org/whl/cpu/torch-2.16.0%2Bcpu-cp312-cp312-manylinux_2_28_${arch}.whl#sha256=${sha256} ; sys_platform == 'linux' and platform_machine == '${arch}'`;
/** The whole environment, pinned. bs-roformer 0.3.10 builds the network the 2024 checkpoint was saved from; later releases do not fit it. */
export const ROFORMER_PKGS = [
  "torch==2.16.0 ; sys_platform != 'linux'",
  linuxTorch("x86_64", "3fbb45061f100b1ecc181ae0f4cae84f485569b51b59d069dff1127e2afb199e"),
  linuxTorch("aarch64", "674cea895e38e9fe44baeb95554083576266e5a3aaa8edf67d2b1d89439dc03e"),
  "beartype==0.23.1", "bs-roformer==0.3.10", "certifi==2026.11.20", "cffi==2.1.1", "charset-normalizer==3.5.3", "cloudpickle==3.1.3",
  "decorator==5.3.2", "einops==0.8.2", "filelock==4.7.0", "fsspec==2026.9.0", "idna==3.22", "jinja2==3.1.6",
  "joblib==1.6.0", "lazy-loader==0.6", "librosa==1.0.1", "llvmlite==0.50.0", "markupsafe==3.0.4", "mpmath==1.3.0",
  "msgpack==1.2.4", "narwhals==2.31.0", "networkx==3.7", "numba==0.68.1", "numpy==2.5.4", "packaging==26.4",
  "platformdirs==4.16.0", "pooch==1.9.0", "pycparser==3.12", "requests==2.34.2", "rotary-embedding-torch==0.9.2", "scikit-learn==1.10.0",
  "scipy==1.18.1", "setuptools==81.0.0", "soundfile==0.14.0", "soxr==1.2.0", "sympy==1.14.0", "threadpoolctl==3.8.0",
  "typing-extensions==4.16.0", "urllib3==2.8.1",
];

export const ROFORMER_PY = HELPER_PRELUDE + HELPER_VERIFY + String.raw`
SR = 44100
HOP = 4 * SR  # the network reads 8 s chunks, each starting half a chunk after the last

def separate(j):
    # The voice is the network's, the music the decoded sound minus it, so the two add up to the input. Chunks overlap by half and cross-fade
    # linearly, so what the network gets wrong near a chunk's edge is faded out by its neighbour. Sound is read and written as the chunks go:
    # memory does not grow with the length. A block of silence stands before the first sample, so it too lies in the middle of a chunk.
    import array, operator
    import torch
    from bs_roformer import MelBandRoformer
    _verify(j["model_file"], j.get("model_sha256"))
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    net = MelBandRoformer(dim=384, depth=6, stereo=True, num_stems=1, time_transformer_depth=1, freq_transformer_depth=1, num_bands=60, dim_head=64,
                          heads=8, attn_dropout=0, ff_dropout=0, flash_attn=True, dim_freqs_in=1025, sample_rate=SR, stft_n_fft=2048, stft_hop_length=441,
                          stft_win_length=2048, stft_normalized=False, mask_estimator_depth=2)
    sd = torch.load(j["model_file"], map_location="cpu", weights_only=True)  # tensors and plain containers only: a checkpoint cannot run code
    net.load_state_dict(sd.get("state_dict", sd))
    del sd
    net.eval().to(device)
    size = HOP * 8  # bytes of HOP frames of stereo float32

    def voice_of(a, b):  # two blocks of interleaved stereo (the last one may be short) -> the voice in the chunk, interleaved
        x = torch.frombuffer(bytearray(a.ljust(size, b"\0") + b.ljust(size, b"\0")), dtype=torch.float32).reshape(-1, 2).t().contiguous()
        with torch.inference_mode(): y = net(x[None].to(device))[0]
        out = array.array("f"); out.frombytes(y.reshape(2, -1).t().contiguous().cpu().numpy().tobytes())
        out.extend(array.array("f", bytes(max(0, 2 * size - 4 * len(out)))))
        return out

    errf = tempfile.TemporaryFile()
    dec = _spawn(["ffmpeg", "-v", "error", "-nostdin", "-discard", "none", "-protocol_whitelist", "file,pipe", "-i", j["path"], "-map", "0:a:0", "-vn", "-sn",
                  "-af", "aresample=%d:${FIRST_PTS}" % SR, "-ac", "2", "-f", "f32le", "-"], stdout=subprocess.PIPE, stderr=errf)
    enc = [_spawn(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "pipe:0", "-c:a", "flac", "-sample_fmt", "s32",
                   "-map_metadata", "-1", "-fflags", "+bitexact", "-f", "flac", out], stdin=subprocess.PIPE, stderr=subprocess.DEVNULL) for out in (j["out"], j["out_music"])]
    ramp = array.array("f", ((i // 2 + 0.5) / HOP for i in range(2 * HOP)))  # 0 -> 1 across a block, the same on both channels
    cur, samples, chunks = dec.stdout.read(size), 0, 0

    def chunk(a, b):
        nonlocal chunks
        out = voice_of(a, b); chunks += 1
        sys.stderr.write("${HELPER_PROGRESS} %d\n" % chunks); sys.stderr.flush()
        return out

    if cur:
        last = chunk(b"", cur)
        while cur:
            block, cur = cur, dec.stdout.read(size)
            now = chunk(block, cur)
            src = array.array("f", block[:len(block) // 8 * 8])
            voice = array.array("f", (t + (h - t) * a for _, t, h, a in zip(src, last[2 * HOP:], now, ramp)))
            for e, arr in zip(enc, (voice, array.array("f", map(operator.sub, src, voice)))): e.stdin.write(arr.tobytes())
            samples, last = samples + len(src) // 2, now
    dec.stdout.close(); dec.wait(); errf.seek(0)
    if dec.returncode != 0: raise SystemExit("ffmpeg exited %s: %s" % (dec.returncode, errf.read().decode("utf8", "replace").strip()[:400]))
    for e in enc:
        e.stdin.close(); e.wait()
        if e.returncode != 0: raise SystemExit("ffmpeg could not write a stem (exit %s)" % e.returncode)
    return {"samples": samples, "sample_rate": SR}

sys.stdout.write(json.dumps(separate(json.loads(sys.argv[1]))))
`;
