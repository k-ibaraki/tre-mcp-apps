export const DAY_MS = 24 * 60 * 60 * 1000;

/** 日本時間の、その日の始まり */
export const jstStart = (date: string) => Date.parse(`${date}T00:00:00+09:00`);

/** 作るのに時間がかかるので、使い回す */
const JST_DATE = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" });

/** 日本時間の日付（2026-12-01 の形。決定36） */
export const toJstDate = (time: number | string) =>
  JST_DATE.format(new Date(time));
