import * as z from "zod";

/** リポジトリを渡す形 */
export const Repository = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/, "org 名/リポジトリ名 の形で書く");

/** リポジトリ名と番号で、PR を渡す形 */
export const PullRequestNumbers = z.strictObject({
  repository: Repository,
  numbers: z.array(z.int().positive()).min(1),
});

/** org の外のリポジトリ */
export const findOutside = (orgName: string, repositories: string[]) =>
  repositories.filter(
    (name) => !name.toLowerCase().startsWith(`${orgName.toLowerCase()}/`),
  );
