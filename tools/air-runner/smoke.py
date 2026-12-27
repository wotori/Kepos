"""Small, offline, deterministic comparison against a resident Transformers model."""

import tempfile
from pathlib import Path

from engine import checkpoint, open_model


def selftest(threads):
    import torch
    from tokenizers import Tokenizer, models
    from transformers import (
        Gemma4Config,
        Gemma4ForConditionalGeneration,
        PreTrainedTokenizerFast,
    )

    torch.set_num_threads(threads)
    torch.manual_seed(7)
    config = Gemma4Config(
        text_config={
            "vocab_size": 64,
            "hidden_size": 32,
            "intermediate_size": 64,
            "num_hidden_layers": 2,
            "layer_types": ["sliding_attention", "full_attention"],
            "attention_k_eq_v": True,
            "hidden_size_per_layer_input": 0,
            "head_dim": 8,
            "global_head_dim": 8,
            "num_attention_heads": 4,
            "num_key_value_heads": 2,
            "num_global_key_value_heads": 2,
            "enable_moe_block": True,
            "num_experts": 4,
            "top_k_experts": 2,
            "moe_intermediate_size": 16,
        },
        vision_config={
            "hidden_size": 32,
            "intermediate_size": 64,
            "num_hidden_layers": 1,
            "num_attention_heads": 4,
            "num_key_value_heads": 4,
            "head_dim": 8,
            "global_head_dim": 8,
            "position_embedding_size": 128,
        },
    )
    reference = Gemma4ForConditionalGeneration(config).to(torch.bfloat16).eval()
    reference.set_experts_implementation("eager")
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=Tokenizer(
            models.WordLevel({str(i): i for i in range(64)}, unk_token="0")
        ),
        eos_token="1",
        pad_token="0",
        chat_template="{{ messages[0]['content'] }}",
    )
    inputs = torch.tensor([[3, 4]])
    expected = reference.generate(inputs, max_new_tokens=5, do_sample=False)
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder)
        reference.save_pretrained(path, max_shard_size="40KB")
        tokenizer.save_pretrained(path)
        index, _ = checkpoint(path)
        model = open_model(path, index, threads)
        try:
            for _ in range(2):
                result = model.generate(inputs, max_new_tokens=5, do_sample=False)
                if not torch.equal(expected, result):
                    raise RuntimeError(
                        "AirLLM output differs from resident Transformers."
                    )
        finally:
            # Release mappings before deleting the temporary fixture on Windows.
            from airllm.persist import model_persister

            model_persister.model_persister = None
            del model
            import gc

            gc.collect()
    print("PASS · tiny synthetic Gemma 4 MoE · CPU BF16 · two runs match Transformers.")
    print("This test does not measure the memory or speed of the 26B model.")
