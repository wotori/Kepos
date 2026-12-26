# The default action is intentionally read-only.
.PHONY: help chat math plasma models test

help:
	@printf '%s\n' 'DEV/OS · быстрый запуск на macOS' '' \
	  '  make chat     Открыть локальную беседу и выбор модели' \
	  '  make math     Открыть интерактивную математику' \
	  '  make plasma   Запустить Plasma Reactor на вкладке «Агент»' \
	  '  make models   Показать модели активных серверов llama.cpp и Ollama' \
	  '  make test     Проверить Python, Node.js и Rust' \
	  '  make help     Показать эту справку' '' \
	  'В беседе нажмите «Настройки» для выбора папок GGUF.' \
	  'Завершить локальный чат в этом терминале — Ctrl+C. Подробности в README.ru.md.'

chat:
	@./tools/qwen-runner/Start.command --talk

math:
	@./tools/qwen-runner/Start.command --talk --math

plasma:
	@./Qwen-Plasma.command

models:
	@./tools/qwen-runner/Start.command --models | python3 -c 'import json,sys; rows=json.load(sys.stdin); print("\n".join(m["name"] for m in rows) or "Серверы не предоставили моделей. Откройте make chat → Настройки.")'

test:
	@python3 -m unittest discover -s tests
	@node --test tools/qwen-runner/test.mjs
	@cargo test --locked -p plasma-reactor
