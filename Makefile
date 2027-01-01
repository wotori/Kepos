.PHONY: kepos-home
kepos-home:
	@./Kepos.command --home

.PHONY: help kepos kepos-remote kepos-quick kepos-public kepos-public-check kepos-public-setup chat guest math plasma models memory unload unload-all test kepos-bench kepos-bench-ui kepos-build kepos-test kepos-browser kepos-web kepos-tree

help:
	@printf '%s\n' 'Kepos · локальные модели, беседы и визуализации' '' \
	  '  make          Открыть локальный Kepos и личный вход через Tailscale' \
	  '  make kepos    Открыть Kepos на 127.0.0.1:8788 с выбором модели (также make chat)' \
	  '  make kepos-space   Собрать модуль Space и открыть Kepos с полем 3D' \
	  '  make kepos-art     Коллекция · L живая модель · Enter спросить · S сохранить · ART_THEME=oled' \
	  '  make kepos-art-live  Новые карточки от локальной модели · MODEL=ollama:имя' \
	  '  make kepos-art-dialogue  Диалог · TOPIC="Тема" · свои роли в ART_SCENE=scene.json · I вмешаться · T размышления' \
	  '  make kepos-art-topic   Исследовать тему · TOPIC="Суворов" или ввод с клавиатуры' \
	  '  make kepos-art-replay  Архив тем · повтор без модели' \
	  '  make kepos-art-gpu   Те же стихи, факты и уравнения на фоне плазмы' \
	  '  make kepos-art-card   Одна карточка JSON · ART_SEED=42 ART_INDEX=0' \
	  '  make kepos-switch-test  Проверить переход и возврат на временной истории' \
	  '  make kepos-core    Собрать отдельное ядро Rust' \
	  '  make kepos-core-skills  Показать инструменты правки и их схемы JSON' \
	  '  make kepos-npc             Собрать движок персонажей и адаптер для игрового сервера' \
	  '  make kepos-npc-package     Подготовить автономный пакет kepos-npc для игры' \
	  '  make kepos-companion-package  Собрать отдельный SDK спутников с SQLite и примерами' \
	  '  make kepos-core-package    Собрать переносимый архив исходников Rust без веб-клиента' \
	  '  make kepos-core-test    Проверить Rust, протокол и работу агента на тестовых файлах' \
	  '  make kepos-clean-debug  Очистить сборки разработки и тестов Kepos Core, сохранив release' \
	  '  make kepos-edit-bench   Сравнить промпты и проверки на локальной Gemma 4 26B' \
	  '  make kepos-lite    Linux · открыть Kepos для ноутбука с малым объёмом ОЗУ' \
	  '  make kepos-lite-setup  Linux · установить llama-server, по желанию MODEL=1b или MODEL=26b' \
	  '  make kepos-cli     Терминал Kepos · локально или SERVER=адрес из kepos-remote' \
	  '  make kepos-reader  История, поиск и карта без Node, сети и запуска модели' \
	  '  make kepos-pack    Собрать и проверить архив Kepos для этой системы без Node.js при запуске' \
	  '  make kepos-cli-pack  Собрать build/kepos.pyz для другого ноутбука' \
	  '  make kepos-remote  Личный Kepos через Tailscale до Ctrl+C' \
	  '  make kepos-remote-test  Проверить удалённые режимы без туннеля' \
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

# Optional local renderer. Never execute another checkout in a normal build.
SPACE_DIR ?= $(HOME)/git/ekza/space
FIELD_BUILD := tools/qwen-runner/web/build/field
.PHONY: kepos-space kepos-space-build
kepos-space-build:
	@cd "$(SPACE_DIR)" && npm run field:build
	@mkdir -p "$(FIELD_BUILD)/thumbs"
	@cp "$(SPACE_DIR)/build/field/thumbs/"*.webp "$(FIELD_BUILD)/thumbs/"
	@cp "$(SPACE_DIR)/build/field/ATTRIBUTION.md" "$(FIELD_BUILD)/"
	@cp "$(SPACE_DIR)/build/field/field.js" "$(FIELD_BUILD)/field.js.tmp"
	@mv "$(FIELD_BUILD)/field.js.tmp" "$(FIELD_BUILD)/field.js"

kepos-space: kepos-space-build
	@./Kepos.command

.PHONY: kepos-switch-test kepos-browser-fixture
kepos-browser-fixture:
	@cd tools/kepos-core && cargo test --locked --release --no-run --features browser-fixtures --bin kepos-web-host

kepos-switch-test: kepos-core kepos-build kepos-browser-fixture
	@node --test tools/kepos-core/tests/switch-owner.test.mjs tools/kepos-core/tests/native-web.test.mjs tools/qwen-runner/kepos/start-local.test.mjs

ART_TERMINALS := kepos-art kepos-art-live kepos-art-topic kepos-art-replay kepos-art-dialogue
.PHONY: $(ART_TERMINALS) kepos-art-gpu kepos-art-card
$(ART_TERMINALS) kepos-art-gpu kepos-art-card: export ART_SEED := $(ART_SEED)
kepos-art-card: export ART_INDEX := $(ART_INDEX)
$(ART_TERMINALS): export ART_THEME := $(ART_THEME)
kepos-art kepos-art-live kepos-art-topic kepos-art-dialogue: export ART_MODEL := $(MODEL)
kepos-art-topic kepos-art-replay kepos-art-dialogue: export ART_SUBJECT := $(value TOPIC)
kepos-art-dialogue: export ART_SCENE := $(value ART_SCENE)
$(ART_TERMINALS):
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-core --bin kepos-native --target-dir target
	@python3 dev_console.py --art $(if $(filter-out kepos-art,$@),$(patsubst kepos-%,--%,$@)) \
	  $${ART_SEED:+--art-seed "$$ART_SEED"} $${ART_THEME:+--theme "$$ART_THEME"}

kepos-art-gpu:
	@cargo run --release --locked -p plasma-reactor -- --art $${ART_SEED:+--art-seed "$$ART_SEED"}

kepos-art-card: kepos-art-core
	@tools/kepos-core/target/release/kepos-core art "$${ART_SEED:-42}" "$${ART_INDEX:-0}"

.PHONY: kepos-core kepos-core-test kepos-core-package kepos-core-skills
kepos-core:
	@cd tools/kepos-core && cargo build --locked --release --features web-host --target-dir target

.PHONY: kepos-clean-debug
kepos-clean-debug:
	@cd tools/kepos-core && cargo clean --frozen --profile dev --target-dir target

.PHONY: kepos-art-core
kepos-art-core:
	@cd tools/kepos-core && cargo build --locked --release --target-dir target

kepos-core-package:
	@python3 -B tools/kepos-core/source_package.py

.PHONY: kepos-npc kepos-npc-package kepos-companion-package
kepos-companion-package:
	@python3 -B tools/kepos-core/source_package.py --companion

kepos-npc:
	@cd tools/kepos-core && cargo build --locked -p kepos-npc --release --target-dir target

kepos-npc-package:
	@cd tools/kepos-core && cargo package --locked -p kepos-npc --target-dir target

kepos-core-skills: kepos-relay
	@tools/kepos-core/target/release/kepos-native skills

.PHONY: kepos-edit-bench
kepos-edit-bench: kepos-build kepos-browser-fixture
	@node tools/kepos-core/tests/edit-benchmark.mjs

kepos-core-test: kepos-core kepos-build kepos-browser-fixture
	@cd tools/kepos-core && cargo test --locked --features web-host --workspace --target-dir target
	@cd tools/kepos-core && cargo build --locked -p kepos-npc --target-dir target
	@node --test tools/kepos-core/npc/tests/bridge.test.mjs
	@node --test tools/kepos-core/tests/*.test.mjs

.PHONY: kepos-lite kepos-lite-setup
kepos-lite:
	@bash tools/qwen-runner/linux-lite.sh run

kepos-lite-setup:
	@bash tools/qwen-runner/linux-lite.sh setup

.PHONY: kepos-pack
kepos-pack: kepos-build
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-web-host --bin kepos-native --target-dir target
	@python3 -B tools/kepos-core/package.py

.PHONY: kepos-cli kepos-cli-pack kepos-reader kepos-relay
kepos-relay:
	@cd tools/kepos-core && cargo build --locked --release --features web-host --bin kepos-native --target-dir target

kepos-reader:
	@cd tools/kepos-core && cargo build --frozen --release --features sqlite --bin kepos-store --target-dir target
	@python3 -B tools/kepos-terminal --reader

kepos-cli: export KEPOS_SERVER := $(if $(SERVER),$(SERVER),$(KEPOS_SERVER))
kepos-cli:
	@bash tools/qwen-runner/start-local.sh terminal

kepos-cli-pack:
	@python3 tools/kepos-terminal/pack.py

kepos-remote:
	@./Kepos.command --remote

kepos-quick:
	@./Kepos.command --quick

kepos-public:
	@./Kepos.command --public

.PHONY: kepos-remote-test
kepos-remote-test: kepos-core kepos-build kepos-browser-fixture
	@node --test tools/kepos-core/tests/native-web.test.mjs tools/qwen-runner/kepos/ekza*.test.mjs tools/qwen-runner/kepos/attachments.test.mjs
	@cd tools/qwen-runner/web && ./node_modules/.bin/playwright test -g 'personal|Tailscale|Cloudflare|phone|mobile owner'

kepos-public-setup kepos-public-check:
	@./Kepos.command --$(patsubst kepos-%,%,$@)

guest math:
	@./Kepos.command --$@

plasma:
	@./Qwen-Plasma.command

models memory unload unload-all:
	@/bin/bash tools/qwen-runner/start-local.sh $@

kepos-bench: kepos-build kepos-browser-fixture
	@node tools/kepos-core/tests/benchmark.mjs

kepos-bench-ui: kepos-build kepos-browser-fixture
	@node tools/qwen-runner/web/tests/benchmark.mjs

kepos-build:
	@node tools/qwen-runner/web/build.mjs

kepos-tree: kepos-build
	@cd tools/qwen-runner/tree && ../web/node_modules/.bin/tsc -p . && npm pack --ignore-scripts --pack-destination dist

kepos-web: kepos-build
	@echo 'Kepos Web · http://127.0.0.1:4173/ · Ctrl+C для выхода'
	@python3 -m http.server 4173 --bind 127.0.0.1 --directory tools/qwen-runner/web/dist/site

kepos-test: kepos-build kepos-relay
	@npm --prefix tools/qwen-runner/web test
	@node --test tools/qwen-runner/test.mjs tools/qwen-runner/client/*.test.mjs tools/qwen-runner/kepos/*.test.mjs

kepos-browser: kepos-core kepos-build kepos-browser-fixture
	@npm --prefix tools/qwen-runner/web run test:browser

test: kepos-test airllm-test
	@python3 -m unittest discover -s tests
	@cargo test --locked -p plasma-reactor

include mobile/targets.mk
include tools/air-runner/targets.mk
