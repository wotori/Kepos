# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = [
#   "airllm==4.0.1",
#   "torch==2.10.0",
#   "transformers==5.12.1",
#   "accelerate==1.16.0",
#   "huggingface-hub==1.33.0",
#   "mlx==0.33.0; sys_platform == 'darwin' and platform_machine == 'arm64'",
# ]
# [tool.uv.sources]
# torch = [{ index = "pytorch-cpu", marker = "sys_platform != 'darwin'" }]
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# ///
"""Isolated CPU launcher. No model or network activity on import."""

import argparse
import platform
import sys
from pathlib import Path

from energy import PROFILES, Meter, describe, settings
from engine import MODEL, ROOT, checkpoint, download, free_space, load, required
from web import SITE, serve


def cli():
    parser = argparse.ArgumentParser(description="Kepos · AirLLM CPU")
    parser.add_argument(
        "command", choices=["doctor", "selftest", "download", "chat", "serve"]
    )
    parser.add_argument(
        "--model", type=Path, help="Local Hugging Face directory with safetensors"
    )
    parser.add_argument("--tokens", type=int, help="Reply token cap (1–512)")
    parser.add_argument("--threads", type=int)
    parser.add_argument("--mode", choices=PROFILES, default="standard")
    parser.add_argument("--prompt", help="Single question instead of interactive chat")
    args = parser.parse_args()
    if (args.tokens is not None and not 1 <= args.tokens <= 512) or (
        args.threads is not None and not 1 <= args.threads <= 64
    ):
        parser.error("Use --tokens 1..512 and --threads 1..64.")
    threads, limit = settings(args.mode, args.threads, args.tokens)
    if args.prompt is not None and (args.command != "chat" or not args.prompt.strip()):
        parser.error("--prompt requires chat and a non-empty question.")
    if args.command == "selftest":
        from smoke import selftest

        selftest(threads)
        return
    if args.command == "download":
        if args.model:
            parser.error("download only fetches the pinned Gemma 4 26B.")
        download()
        return
    path = (args.model or MODEL).expanduser().resolve()
    if args.command == "doctor":
        print(
            platform.system(),
            platform.machine(),
            platform.python_version(),
            "· CPU threads",
            threads,
            "· tokens",
            limit,
        )
        print(f"Cache {ROOT} · free {free_space() / 2**30:.1f} GiB")
        print(
            "Kepos Web",
            "ready" if (SITE / "index.html").exists() else "needs npm run build",
        )
        if not path.exists() and not args.model:
            print(
                f"Gemma 4 26B missing. Keep {required() / 2**30:.1f} GiB free before download."
            )
            return
    index, size = checkpoint(path)
    print(f"{path} · {size / 2**30:.2f} GiB · {len(set(index.values()))} shards")
    if args.command == "doctor":
        return
    if args.command == "serve" and not (SITE / "index.html").is_file():
        parser.error("Run npm --prefix tools/qwen-runner/web run build first.")
    generate = load(path, index, threads)
    if args.command == "serve":
        serve(generate, path.name, args.tokens, args.threads, args.mode)
        return
    print(f"{args.mode} · CPU {threads} · {limit} tokens")
    history = []
    while True:
        question = args.prompt if args.prompt else input("\nYou › ").strip()
        if question == "/exit":
            return
        if question == "/clear":
            history.clear()
            continue
        if not question:
            continue
        turn = {"role": "user", "content": question}
        reply = []

        def emit(text, reply=reply):
            reply.append(text)
            print(text, end="", flush=True)

        with Meter() as meter:
            count, capped = generate(history + [turn], limit, emit, threads)
        seconds = meter.result["seconds"]
        print(
            f"\n{count} tokens · {seconds:.1f} s · {count / max(seconds, 0.001):.2f} tok/s",
            "(limit)" if capped else "",
        )
        print(describe(meter.result))
        if args.prompt:
            return
        history = (history + [turn, {"role": "assistant", "content": "".join(reply)}])[
            -12:
        ]


if __name__ == "__main__":
    try:
        cli()
    except (KeyboardInterrupt, EOFError):
        print()
    except (OSError, ValueError, RuntimeError, ImportError) as error:
        sys.exit(f"AirLLM: {error}")
