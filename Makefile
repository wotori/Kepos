# The default action is intentionally read-only.
.PHONY: help kepos chat guest math plasma models memory unload unload-all test kepos-bench

help:
	@printf '%s\n' 'Kepos и Plasma Reactor · быстрый запуск на macOS' '' \
	  '  make kepos    Открыть Kepos, локальный чат с выбором модели (также make chat)' \
	  '  make guest    Выбрать модель и открыть гостевой чат на 30 минут в своей сети' \
	  '  make math     Открыть интерактивную математику' \
	  '  make plasma   Запустить Plasma Reactor на вкладке «Агент»' \
	  '  make models   Показать доступные модели llama.cpp и Ollama' \
	  '  make memory   Показать модели в памяти и команды выгрузки' \
	  '  make unload MODEL=llama   Выгрузить одну модель по идентификатору' \
	  '  make unload-all           Выгрузить все доступные для остановки модели' \
	  '  make kepos-bench  Проверить скорость обновления истории на тестовых данных' \
	  '  make test     Проверить Python, Node.js и Rust' \
	  '  make help     Показать эту справку' '' \
	  'В Kepos нажмите «Настройки» для выбора папок GGUF.' \
	  'Завершить локальный чат в этом терминале — Ctrl+C. Подробности в README.ru.md.'

kepos chat:
	@./Kepos.command

guest:
	@./Kepos.command --guest

math:
	@./Kepos.command --math

plasma:
	@./Qwen-Plasma.command

models:
	@./tools/qwen-runner/Start.command --models | python3 -c 'import json,sys; rows=json.load(sys.stdin); print("\n".join(m["name"] for m in rows) or "Серверы не предоставили моделей. Откройте Kepos → Настройки.")'

memory:
	@./tools/qwen-runner/Start.command --memory

unload:
	@./tools/qwen-runner/Start.command --unload

unload-all:
	@./tools/qwen-runner/Start.command --unload-all

kepos-bench:
	@node tools/qwen-runner/kepos/benchmark.mjs

test:
	@python3 -m unittest discover -s tests
	@node --test tools/qwen-runner/test.mjs tools/qwen-runner/kepos/*.test.mjs
	@cargo test --locked -p plasma-reactor
