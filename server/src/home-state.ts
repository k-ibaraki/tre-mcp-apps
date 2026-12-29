import * as z from "zod";

/** open_home が画面に渡すもの。使える org が複数あって決まらないときは、orgs だけを渡す */
export const HomeState = z.union([
  z.object({ org: z.string() }),
  z.object({ orgs: z.array(z.string()) }),
]);
export type HomeState = z.infer<typeof HomeState>;
