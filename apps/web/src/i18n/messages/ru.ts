import type { Messages } from "./en";

/** Russian message dictionary; keys mirror en.ts exactly. */
export const ruMessages: Messages = {
  appName: "Mono Talk",
  tagline: "Рация для групповых покатушек",
  languageLabel: "Язык",
  switchTo: "Переключить язык на {language}",
  pttLabel: "Нажми и говори",
  pttHint: "Голос ещё не подключён — это каркас приложения.",
  healthTitle: "Статус API",
  healthLoading: "Проверяем API...",
  healthError: "API недоступен",
  healthRetry: "Повторить",
  healthStatus: "Статус",
  healthVersion: "Версия",
  healthUptime: "Время работы",
  uptimeSeconds: "{seconds} с",
  uptimeWithMinutes: "{minutes} мин {seconds} с",
  footerNote: "Каркас: ни аккаунтов, ни комнат, ни звука пока нет.",
};
