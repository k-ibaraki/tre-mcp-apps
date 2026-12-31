import { inspect } from "node:util";

/** AWS のエラーの文には、アカウント ID が入ることがある。会話には出さず、ログにだけ書く（決定36） */
export async function hideStoreError<T>(
  log: (line: string) => void,
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    log(`${what}ない: ${inspect(error)}`);
    throw new Error(
      `${what}ませんでした。時間をおいて、もう一度試してください。`,
    );
  }
}
