import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createStack, SECRET_NAME } from "./stack.js";

let codeDir: string;
let template: Template;

beforeAll(() => {
  codeDir = mkdtempSync(join(tmpdir(), "tre-infra-"));
  writeFileSync(join(codeDir, "index.mjs"), "");
  template = Template.fromStack(
    createStack(
      new App(),
      {
        account: "000000000000",
        githubClientId: "client-1",
        allowedOrgs: "org-a,org-b",
      },
      codeDir,
    ),
  );
});
afterAll(() => rmSync(codeDir, { recursive: true, force: true }));

/** 条件に合うものの、名前と中身を返す */
function find(type: string, props: object = {}) {
  return Object.entries(
    template.findResources(type, { Properties: Match.objectLike(props) }),
  );
}

/** シークレットを読む権限 */
const READ_SECRET = {
  PolicyDocument: {
    Statement: [
      {
        Effect: "Allow",
        Action: Match.arrayWith(["secretsmanager:GetSecretValue"]),
        Resource: {
          "Fn::Join": [
            "",
            Match.arrayWith([
              Match.stringLikeRegexp(`:secret:${SECRET_NAME}-\\?{6}$`),
            ]),
          ],
        },
      },
    ],
  },
};

describe("createStack", () => {
  test("まとめたサーバーを、設定を渡して起動する。シークレットは名前だけを渡す", () => {
    const revisions = find("AWS::Lambda::WebFunctionRevision", {
      BuildConfig: { RuntimeConfig: { Runtime: "nodejs24.x" } },
      ServiceConfig: {
        EnvironmentVariables: Match.objectEquals({
          AWS_LAMBDA_NODEJS_ENTRYPOINT: "index.mjs",
          GITHUB_CLIENT_ID: "client-1",
          GITHUB_CLIENT_SECRET_ID: SECRET_NAME,
          ALLOWED_ORGS: "org-a,org-b",
        }),
      },
    });
    expect(revisions).toHaveLength(1);
  });

  test("公開の URL を 1 つ作り、/mcp を付けて出力する", () => {
    const endpoints = find("AWS::Lambda::WebFunctionEndpoint", {
      AuthType: "ApplicationManaged",
    });
    expect(endpoints).toHaveLength(1);
    expect(template.findOutputs("McpUrl")).toMatchObject({
      McpUrl: {
        Value: {
          "Fn::Join": [
            "",
            [
              "https://",
              { "Fn::GetAtt": [endpoints[0]?.[0], "DomainName"] },
              "/mcp",
            ],
          ],
        },
      },
    });
  });

  test("シークレットを読む権限だけが、起動する前にサーバーに付く", () => {
    const policies = find("AWS::IAM::Policy", READ_SECRET);
    const revisions = find("AWS::Lambda::WebFunctionRevision");
    expect(policies).toHaveLength(1);
    expect(revisions[0]?.[1].DependsOn).toContain(policies[0]?.[0]);
  });

  test("ログは、どれも 1 か月で消す", () => {
    const all = find("AWS::Logs::LogGroup");
    expect(all).toHaveLength(1);
    expect(find("AWS::Logs::LogGroup", { RetentionInDays: 30 })).toEqual(all);
  });
});
