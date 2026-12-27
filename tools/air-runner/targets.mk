.PHONY: airllm-check airllm-download airllm-chat airllm-web airllm-test airllm-selftest

airllm-check:
	@python3 tools/air-runner/run.py doctor

airllm-download:
	@uv run --locked --python 3.11 tools/air-runner/run.py download

airllm-chat:
	@uv run --locked --python 3.11 tools/air-runner/run.py chat --mode "$${MODE:-standard}"

airllm-web: kepos-build
	@uv run --locked --python 3.11 tools/air-runner/run.py serve

.PHONY: power
power:
	@python3 tools/power/sensors.py --check

airllm-test:
	@python3 -m unittest discover -s tools/power
	@python3 -m unittest discover -s tools/air-runner

airllm-selftest:
	@uv run --locked --python 3.11 tools/air-runner/run.py selftest
