# The default action is intentionally read-only.
.PHONY: help kepos kepos-remote kepos-quick kepos-public kepos-public-check kepos-public-setup chat guest math plasma models memory unload unload-all test kepos-bench kepos-bench-ui kepos-build kepos-test kepos-browser kepos-web kepos-tree

help:
	@printf '%s\n' 'Kepos · локальные модели, беседы и визуализации' '' \
	  '  make kepos    Открыть Kepos на 127.0.0.1:8788 с выбором модели (также make chat)' \
	  '  make kepos-art     Сад идей в терминале · пробел и стрелки' \
	  '  make kepos-art-gpu   Те же стихи, факты и уравнения на фоне плазмы' \
	  '  make kepos-art-card   Одна карточка JSON · ART_SEED=42 ART_INDEX=0' \
	  '  make kepos-rust    Полный сервер Node.js с ядром Rust. Дальше достаточно make kepos' \
	  '  make kepos-legacy  Открыть локальный Kepos без Rust (терминал — make kepos-cli-legacy)' \
	  '  make kepos-switch-test  Проверить переход и возврат на временной истории' \
	  '  make kepos-core    Собрать отдельное ядро Rust' \
	  '  make kepos-core-skills  Показать инструменты правки и их схемы JSON' \
	  '  make kepos-core-package    Собрать переносимый архив исходников Rust без веб-клиента' \
	  '  make kepos-core-test    Проверить Rust, протокол и работу агента на тестовых файлах' \
	  '  make kepos-core-bench   Сравнить подготовку контекста и поток JS и Rust без модели' \
	  '  make kepos-edit-bench   Сравнить промпты и проверки на локальной Gemma 4 26B' \
	  '  make kepos-lite    Linux · открыть Kepos для ноутбука с малым объёмом ОЗУ' \
	  '  make kepos-lite-setup  Linux · установить llama-server, по желанию MODEL=1b или MODEL=26b' \
	  '  make kepos-cli     Терминал Kepos · локально или SERVER=адрес из kepos-remote' \
	  '  make kepos-cli-rust  Локальный терминал · ядро Rust, O для просмотра очереди' \
	  '  make kepos-reader  История, поиск и карта без Node, сети и запуска модели' \
	  '  make kepos-native  Локальный чат и история на Rust без Node.js' \
	  '  make kepos-native-web  Локальный Rust-сервер для браузера и терминала с агентом' \
	  '  make kepos-pack    Собрать и проверить архив Kepos для этой системы без Node.js при запуске' \
	  '  make kepos-cli-pack  Собрать build/kepos.pyz для другого ноутбука' \
	  '  make kepos-remote  Личный Kepos через Tailscale до Ctrl+C' \
	  '  make kepos-remote-rust  Личный Kepos через Tailscale с ядром Rust' \
	  '  make kepos-remote-test  Проверить удалённые режимы без туннеля' \
	  '  make kepos-quick-rust / kepos-public-rust  Те же режимы Cloudflare с ядром Rust' \
	  '  make kepos-quick KEPOS_EMAIL=...  Cloudflare на 2 часа без домена и VPN' \
	  '  make kepos-public-setup  Настроить поддомен Cloudflare Access' \
	  '  make kepos-public  Личный Kepos через Cloudflare Access до Ctrl+C' \
	  '  make kepos-public-check  Проверить настройки Cloudflare без запуска туннеля' \
	  '  make kepos-android-ekza  Собрать APK с входом через Ekza и голосовым вводом без VPN' \
	  '  make kepos-android-ekza-install  Установить сборку Ekza на Android по USB' \
	  '  make kepos-android-quick  Собрать APK без VPN для временных ссылок Cloudflare' \
	  '  make kepos-android  Собрать APK для личного доступа через Tailscale' \
	  '  make kepos-android-install  Собрать, установить и запустить на Android по USB' \
	  '  make kepos-iphone   Открыть проект в Xcode для запуска на iPhone' \
	  '  make kepos-ios      Собрать приложение для симулятора iPhone' \
	  '  make kepos-ipa TEAM_ID=...  Собрать IPA с действующим профилем разработки' \
	  '  make kepos-mobile   Собрать Android APK и приложение для симулятора iPhone' \
	  '  make guest    Выбрать модель и открыть гостевой чат на 30 минут в своей сети' \
	  '  make math     Открыть интерактивную математику' \
	  '  make plasma   Запустить Plasma Reactor на вкладке «Агент»' \
	  '  make power    Проверить датчики питания и температуры за две секунды' \
	  '  make airllm-check  Проверить место для Gemma 4 26B на CPU' \
	  '  make airllm-selftest  Сравнить AirLLM с Transformers на маленькой тестовой модели' \
	  '  make airllm-download  Скачать веса Gemma 4 26B-A4B IT (~52 ГБ)' \
	  '  make airllm-chat  Чат в терминале через AirLLM' \
	  '  make airllm-web   Kepos Web с AirLLM на 127.0.0.1:8181' \
	  '  make models   Показать доступные модели llama.cpp и Ollama' \
	  '  make memory   Показать модели в памяти и команды выгрузки' \
	  '  make memory-rust  Проверить загруженные модели через Kepos Core' \
	  '  make unload MODEL=llama   Выгрузить одну модель по идентификатору' \
	  '  make unload-all           Выгрузить все доступные для остановки модели' \
	  '  make kepos-web      Открыть статическую версию на 127.0.0.1:4173' \
	  '  make kepos-build    Собрать интерфейсы с проверкой TypeScript' \
	  '  make kepos-tree     Собрать пакет @kepos/tree для другого проекта' \
	  '  make kepos-test     Проверить Kepos и локальный сервер' \
	  '  make kepos-browser  Проверить Kepos в Chrome на тестовых данных' \
	  '  make kepos-bench-ui  Замерить открытие длинной беседы в Chrome' \
	  '  make kepos-bench  Проверить скорость обновления истории на тестовых данных' \
	  '  make test     Проверить Kepos, Node.js, Python и Rust' \
	  '  make help     Показать эту справку' '' \
	  'В Kepos нажмите «Настройки» для выбора папок GGUF.' \
	  'Завершить локальный чат в этом терминале — Ctrl+C. Подробности в README.ru.md.'

kepos chat:
	@./Kepos.command

.PHONY: kepos-legacy kepos-switch-test
kepos-legacy:
	@./tools/qwen-runner/Start.command --talk

kepos-switch-test: kepos-core kepos-build
	@node --test tools/kepos-core/tests/switch-owner.test.mjs tools/kepos-core/tests/queue-link.test.mjs tools/qwen-runner/kepos/start-local.test.mjs

.PHONY: kepos-art kepos-art-gpu kepos-art-card
kepos-art kepos-art-gpu kepos-art-card: export ART_SEED := $(ART_SEED)
kepos-art-card: export ART_INDEX := $(ART_INDEX)
kepos-art: kepos-art-core
	@python3 dev_console.py --art $${ART_SEED:+--art-seed "$$ART_SEED"}

kepos-art-gpu:
	@cargo run --release --locked -p plasma-reactor -- --art $${ART_SEED:+--art-seed "$$ART_SEED"}

kepos-art-card: kepos-art-core
	@tools/kepos-core/target/release/kepos-core art "$${ART_SEED:-42}" "$${ART_INDEX:-0}"

.PHONY: kepos-core kepos-rust kepos-core-test kepos-core-package kepos-core-bench kepos-core-skills
kepos-core:
	@cd tools/kepos-core && cargo build --locked --release --features web-host --target-dir target

.PHONY: kepos-art-core
kepos-art-core:
	@cd tools/kepos-core && cargo build --locked --release --target-dir target

kepos-core-package:
	@cd tools/kepos-core && cargo package --locked --target-dir target

kepos-core-skills: kepos-core
	@if [ -n "$$KEPOS_EDITOR_PACK" ]; then node tools/qwen-runner/kepos/editor-pack.mjs; \
	else tools/kepos-core/target/release/kepos-core skills; fi

kepos-core-bench: kepos-core
	@node tools/qwen-runner/kepos/core-benchmark.mjs

.PHONY: kepos-edit-bench
kepos-edit-bench: kepos-core
	@node tools/qwen-runner/kepos/edit-benchmark.mjs

.PHONY: kepos-history-bench
kepos-history-bench: kepos-core
	@node tools/qwen-runner/kepos/history-benchmark.mjs

kepos-rust: kepos-core
	@./Kepos.command --rust

kepos-core-test: kepos-core kepos-build
	@cd tools/kepos-core && cargo test --locked --features web-host
	@node --test tools/kepos-core/tests/*.test.mjs tools/qwen-runner/kepos/core-transport.test.mjs
	@KEPOS_TEST_RUST=1 node --test tools/qwen-runner/kepos/jobs-http.test.mjs

.PHONY: kepos-lite kepos-lite-setup
kepos-lite:
	@bash tools/qwen-runner/linux-lite.sh run

kepos-lite-setup:
	@bash tools/qwen-runner/linux-lite.sh setup

.PHONY: kepos-pack
kepos-pack: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --bin kepos-native --target-dir target
	@python3 -B tools/kepos-core/package.py

.PHONY: kepos-native-web
kepos-native-web: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --target-dir target
	@tools/kepos-core/target/release/kepos-web-host

.PHONY: kepos-cli kepos-cli-rust kepos-cli-legacy kepos-cli-pack kepos-reader kepos-native
kepos-native:
	@cd tools/kepos-core && cargo build --frozen --release --features sqlite,local-http --bin kepos-native --target-dir target
	@python3 -B tools/kepos-terminal --native

kepos-reader:
	@cd tools/kepos-core && cargo build --frozen --release --features sqlite --bin kepos-store --target-dir target
	@python3 -B tools/kepos-terminal --reader

kepos-cli kepos-cli-rust kepos-cli-legacy: export KEPOS_SERVER := $(if $(SERVER),$(SERVER),$(KEPOS_SERVER))
kepos-cli:
	@bash tools/qwen-runner/start-local.sh terminal

kepos-cli-legacy:
	@python3 -B tools/kepos-terminal

kepos-cli-rust: kepos-core
	@python3 -B tools/kepos-terminal --rust

kepos-cli-pack:
	@python3 tools/kepos-terminal/pack.py

kepos-remote:
	@./Kepos.command --remote

kepos-quick:
	@./Kepos.command --quick

kepos-public:
	@./Kepos.command --public

.PHONY: kepos-remote-test
kepos-remote-test: kepos-core kepos-build
	@KEPOS_TEST_RUST=1 node --test tools/kepos-core/tests/remote.test.mjs \
	  tools/qwen-runner/kepos/remote.test.mjs tools/qwen-runner/kepos/cloudflare.test.mjs \
	  tools/qwen-runner/kepos/quick.test.mjs tools/qwen-runner/kepos/reopen.test.mjs \
	  tools/qwen-runner/kepos/ekza*.test.mjs tools/qwen-runner/kepos/attachments.test.mjs

.PHONY: kepos-remote-rust kepos-quick-rust kepos-public-rust
kepos-remote-rust: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --target-dir target
	@tools/kepos-core/target/release/kepos-web-host --remote

kepos-quick-rust kepos-public-rust: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --target-dir target
	@tools/kepos-core/target/release/kepos-web-host --$(patsubst kepos-%-rust,%,$@)

kepos-public-setup kepos-public-check:
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --target-dir target
	@tools/kepos-core/target/release/kepos-web-host --$(patsubst kepos-%,%,$@)

guest: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --target-dir target
	@tools/kepos-core/target/release/kepos-web-host --guest

math: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --target-dir target
	@tools/kepos-core/target/release/kepos-web-host --math

plasma:
	@./Qwen-Plasma.command

models:
	@./tools/qwen-runner/Start.command --models | python3 -c 'import json,sys; rows=json.load(sys.stdin); print("\n".join(m["name"] for m in rows) or "Серверы не предоставили моделей. Откройте Kepos → Настройки.")'

memory:
	@./tools/qwen-runner/Start.command --memory

.PHONY: memory-rust
memory-rust: kepos-core
	@node --input-type=module -e 'import {localMemory} from "./tools/qwen-runner/kepos/local-memory.mjs"; import {describeMemory} from "./tools/qwen-runner/memory.mjs"; console.log(describeMemory(await localMemory().snapshot()))'

unload:
	@./tools/qwen-runner/Start.command --unload

unload-all:
	@./tools/qwen-runner/Start.command --unload-all

kepos-bench:
	@node tools/qwen-runner/kepos/benchmark.mjs

kepos-bench-ui: kepos-build
	@node tools/qwen-runner/web/tests/benchmark.mjs

kepos-build:
	@node tools/qwen-runner/web/build.mjs

kepos-tree: kepos-build
	@cd tools/qwen-runner/tree && ../web/node_modules/.bin/tsc -p . && npm pack --ignore-scripts --pack-destination dist

kepos-web: kepos-build
	@echo 'Kepos Web · http://127.0.0.1:4173/ · Ctrl+C для выхода'
	@python3 -m http.server 4173 --bind 127.0.0.1 --directory tools/qwen-runner/web/dist/site

kepos-test: kepos-build
	@npm --prefix tools/qwen-runner/web test
	@node --test tools/qwen-runner/test.mjs tools/qwen-runner/kepos/*.test.mjs

kepos-browser: kepos-build
	@npm --prefix tools/qwen-runner/web run test:browser

.PHONY: kepos-browser-rust
kepos-browser-rust: kepos-core kepos-build
	@KEPOS_TEST_RUST=1 npm --prefix tools/qwen-runner/web run test:browser

test: kepos-test airllm-test
	@python3 -m unittest discover -s tests
	@cargo test --locked -p plasma-reactor

include mobile/targets.mk
include tools/air-runner/targets.mk
