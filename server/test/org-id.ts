import { Login, type OrgId } from "../src/github-verifier.js";

/** テスト用の org の ID。本番と同じく、Login を通さないと作れない */
export function orgId(id: number): OrgId {
  const login = Login.parse({ githubUserId: 1, orgs: [{ id, name: "org" }] });
  return login.orgs[0]?.id as OrgId;
}
