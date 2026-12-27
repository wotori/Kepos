"""CPU text inference for the official Gemma 4 26B-A4B IT checkpoint."""

import json
import os
import re
import shutil
import tempfile
from pathlib import Path

ROOT = (
    Path(os.environ.get("KEPOS_AIR_HOME", Path.home() / ".cache" / "kepos-air"))
    .expanduser()
    .resolve()
)
REPO = "google/gemma-4-26B-A4B-it"
REVISION = "4d7ae4984b7db7de8f8457170b3f1a419ee76d52"
MODEL = ROOT / REPO.split("/")[1]
CONTEXT = 1024
SHARDS = {
    "model-00001-of-00002.safetensors": 49907246508,
    "model-00002-of-00002.safetensors": 1704763408,
}
FILES = [
    "config.json",
    "generation_config.json",
    "tokenizer_config.json",
    "tokenizer.json",
    "chat_template.jinja",
    "model.safetensors.index.json",
]


def free_space():
    parent = ROOT
    while not parent.exists():
        parent = parent.parent
    return shutil.disk_usage(parent).free


def required():
    return (
        sum(
            size
            for name, size in SHARDS.items()
            if not (MODEL / name).is_file() or (MODEL / name).stat().st_size != size
        )
        + 3 * 2**30
    )


def download():
    from huggingface_hub import snapshot_download

    if free_space() < required():
        raise ValueError(
            f"Need {required() / 2**30:.1f} GiB free on the cache drive, including reserve."
        )
    print(f"Downloading {REPO} (~52 GB) to {MODEL}")
    snapshot_download(
        REPO,
        revision=REVISION,
        local_dir=str(MODEL),
        token=False,
        max_workers=1,
        allow_patterns=FILES + list(SHARDS),
    )
    checkpoint(MODEL)
    print("Ready:", MODEL)


def checkpoint(path):
    if not path.is_dir():
        raise ValueError(
            "Provide a local Gemma 4 safetensors folder or run download first."
        )
    for name in FILES:
        if not (path / name).is_file():
            raise ValueError("Missing " + name)
    # AirLLM may otherwise enable custom code or prefer a PyTorch pickle index.
    if list(path.glob("*.py")) or list(path.glob("*.bin*")):
        raise ValueError(
            "Use a safetensors-only folder without Python or pickle files."
        )

    def read(name):
        data = json.loads((path / name).read_text(encoding="utf-8"))
        if not isinstance(data, dict) or "auto_map" in data:
            raise ValueError("Invalid metadata or custom model code.")
        return data

    config = read("config.json")
    read("tokenizer_config.json")
    text = config.get("text_config") or {}
    if (
        config.get("model_type") != "gemma4"
        or not text.get("enable_moe_block")
        or not text.get("tie_word_embeddings")
        or config.get("quantization_config")
    ):
        raise ValueError(
            "Expected the original Gemma 4 MoE checkpoint with tied embeddings."
        )
    index = read("model.safetensors.index.json").get("weight_map")
    if (
        not isinstance(index, dict)
        or not index
        or not all(
            isinstance(v, str) and re.fullmatch(r"model-\d+-of-\d+\.safetensors", v)
            for v in index.values()
        )
    ):
        raise ValueError("Invalid safetensors index.")
    size = 0
    for name in set(index.values()):
        file = path / name
        if not file.is_file():
            raise ValueError("Missing " + name)
        size += file.stat().st_size
    return index, size


class MappedLayers:
    """AirLLM persistence adapter. Keep the two original files memory-mapped."""

    def __init__(self, path, index):
        from safetensors import safe_open

        self.index = index
        self.shards = {
            name: safe_open(str(path / name), framework="pt", device="cpu")
            for name in set(index.values())
        }
        keys = {name: set(shard.keys()) for name, shard in self.shards.items()}
        for key, name in index.items():
            if key not in keys[name]:
                raise ValueError(f"Missing tensor {key} in {name}")

    def model_persist_exist(self, layer_name, path):
        # The splitter passes names with a trailing dot.
        if not any(k.startswith(layer_name) for k in self.index):
            raise ValueError(f"Missing layer {layer_name}")
        return True

    def load_model(self, layer_name, path):
        prefix = layer_name + "."
        return {
            key: self.shards[name].get_tensor(key)
            for key, name in self.index.items()
            if key.startswith(prefix)
        }

    def persist_model(self, *args):
        raise RuntimeError("Unexpected attempt to duplicate the model on disk.")


def fit(tokenize, messages, limit):
    """Preserve system and current prompt. Drop oldest complete pairs only."""
    first = int(messages[0]["role"] == "system")
    while True:
        ids = tokenize(messages)
        if len(ids) + limit <= CONTEXT:
            return ids
        if len(messages) - first < 3:
            raise ValueError(
                "Prompt exceeds 1024 tokens. Shorten it or reduce --tokens."
            )
        messages = messages[:first] + messages[first + 2 :]


def open_model(path, index, threads):
    os.environ.update(
        HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", TOKENIZERS_PARALLELISM="false"
    )
    import torch
    from airllm.airllm_base import AirLLMBaseModel
    from airllm.persist import model_persister
    from transformers import AutoTokenizer

    class GemmaText(AirLLMBaseModel):
        def set_layer_names_dict(self):
            self.layer_names_dict = {
                "embed": "model.language_model.embed_tokens",
                "layer_prefix": "model.language_model.layers",
                "norm": "model.language_model.norm",
                "lm_head": "lm_head",
            }

        def get_tokenizer(self, hf_token=None):
            return AutoTokenizer.from_pretrained(
                path, local_files_only=True, trust_remote_code=False
            )

    torch.set_num_threads(threads)
    # AirLLM 4.0.1 uses one process-wide persistence backend. This launcher
    # owns one model and serializes requests. Never write into the checkpoint.
    model_persister.model_persister = MappedLayers(path, index)
    with tempfile.TemporaryDirectory() as scratch:
        (Path(scratch) / "splitted_model").mkdir()
        model = GemmaText(
            str(path),
            device="cpu",
            dtype=torch.bfloat16,
            max_seq_len=CONTEXT,
            layer_shards_saving_path=scratch,
            prefetching=False,
            load_resident=False,
            clean_memory_per_layer=False,
            delete_original=False,
        )
    # On a small CPU, avoid a fused kernel that may materialize every expert.
    model.model.set_experts_implementation("eager")
    model.model.eval()
    return model


def load(path, index, threads):
    model = open_model(path, index, threads)
    import torch
    from transformers import TextStreamer

    tokenizer = model.tokenizer

    def tokenize(messages):
        return tokenizer.apply_chat_template(
            messages,
            tokenize=True,
            return_dict=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )

    def generate(messages, limit, emit, cpu_threads):
        if torch.get_num_threads() != cpu_threads:
            torch.set_num_threads(cpu_threads)
        ids = fit(tokenize, messages, limit)

        class Output(TextStreamer):
            def on_finalized_text(self, text, stream_end=False):
                if text:
                    emit(text)

        inputs = torch.tensor([ids], dtype=torch.long)
        with torch.inference_mode():
            result = model.generate(
                input_ids=inputs,
                attention_mask=torch.ones_like(inputs),
                max_new_tokens=limit,
                do_sample=False,
                use_cache=True,
                streamer=Output(tokenizer, skip_prompt=True, skip_special_tokens=True),
            )
        count = result.shape[1] - len(ids)
        eos = model.model.generation_config.eos_token_id
        return count, count == limit and result[0, -1].item() not in (
            eos if isinstance(eos, list) else [eos]
        )

    return generate
