# Стратегии выполнения задач Kepos

Локальный агент работает в [едином ядре](../../../kepos-core/README.md#инструменты-редактора).
Выберите «Агент» в форме отправки и откройте «Настройки → Агент».

- В режиме `once` ядро готовит один вариант файла и проверяет его.
- В режиме `repair` [исполнитель](../../../kepos-core/src/store/native/generation/agent/mod.rs) ограничивает число исправлений и время проверки. [Редактор](../../../kepos-core/src/store/native/generation/agent/editor/mod.rs) читает окна исходника и выполняет проверяемые замены.
- [Генератор](../../../kepos-core/src/store/native/generation/agent/draft.rs) собирает части черновика внутри задачи. [Проверка](../../../kepos-core/src/store/native/generation/agent/check.rs) работает с временной копией. [Журнал](../../../kepos-core/src/store/native/workspace/publication.rs) позволяет сверить результат при обрыве связи.

Команда `make kepos-core-skills` показывает доступные инструкции. Чтобы проверить пакет чтения кода и запустить с ним интерфейс, выполните в корне репозитория

```sh
KEPOS_EDITOR_PACK=tools/kepos-core/packs/code.json make kepos-core-skills
KEPOS_EDITOR_PACK=tools/kepos-core/packs/code.json make kepos
```

[Выбор действия](../../../kepos-core/src/store/native/generation/project.rs) и права на запись проверяет владелец профиля. Добавление подсказки или навыка не расширяет эти права. При изменении стратегии проверьте отказ, отмену, конфликт версий и восстановление подтверждения через `make kepos-core-test` и `make kepos-browser`.
