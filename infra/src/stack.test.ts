import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, type Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createStack, SECRET_NAME } from "./stack.js";

let codeDir: string;
let stack: Stack;
let template: Template;

beforeAll(() => {
  codeDir = mkdtempSync(join(tmpdir(), "tre-infra-"));
  writeFileSync(join(codeDir, "index.mjs"), "");
  stack = createStack(
    new App(),
    {
      account: "000000000000",
      githubClientId: "client-1",
      allowedOrgs: "org-a,org-b",
    },
    codeDir,
    "2026-01-02T03:04:05.678Z",
  );
  template = Template.fromStack(stack);
});
afterAll(() => rmSync(codeDir, { recursive: true, force: true }));

/** 条件に合うものの、名前と中身を返す */
function find(type: string, props: object = {}) {
  return Object.entries(
    template.findResources(type, { Properties: Match.objectLike(props) }),
  );
}

describe("createStack", () => {
  test("設定したアカウントの、東京リージョンに置く", () => {
    expect(stack.account).toBe("000000000000");
    expect(stack.region).toBe("ap-northeast-1");
  });

  test("デプロイのたびに変わる値を入れ、サーバーを作り直させる", () => {
    const [revision] = find("AWS::Lambda::WebFunctionRevision");
    expect(JSON.stringify(revision?.[1])).toContain("2026-01-02T03:04:05.678Z");
  });

  test("まとめたサーバーを、設定を渡して起動する。シークレットは名前だけを渡す", () => {
    const revisions = find("AWS::Lambda::WebFunctionRevision", {
      BuildConfig: { RuntimeConfig: { Runtime: "nodejs24.x" } },
      ServiceConfig: {
        EnvironmentVariables: Match.objectEquals({
          AWS_LAMBDA_NODEJS_ENTRYPOINT: "index.mjs",
          GITHUB_CLIENT_ID: "client-1",
          GITHUB_CLIENT_SECRET_ID: SECRET_NAME,
          ALLOWED_ORGS: "org-a,org-b",
          TABLE_NAME: { Ref: find("AWS::DynamoDB::GlobalTable")[0]?.[0] },
        }),
      },
    });
    expect(revisions).toHaveLength(1);
  });

  test("1 回の処理は 120 秒で打ち切る", () => {
    const [revision] = find("AWS::Lambda::WebFunctionRevision");
    expect(JSON.stringify(revision?.[1])).toMatch(/"Timeout[^"]*":120\b/);
  });

  test("実績の表は、使った分だけの料金にし、スタックを消しても残し、過去の時点に戻せる", () => {
    const tables = find("AWS::DynamoDB::GlobalTable", {
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      Replicas: [
        Match.objectLike({
          DeletionProtectionEnabled: true,
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
          },
        }),
      ],
    });
    expect(tables).toHaveLength(1);
    expect(tables[0]?.[1]).toMatchObject({
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  test("期限の来た下書きを消す", () => {
    expect(
      find("AWS::DynamoDB::GlobalTable", {
        TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
      }),
    ).toHaveLength(1);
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

  test("シークレットを読むこと、表を org を決めて読むこと、1 件ずつ書くこと・直すこと・消すことだけを、起動する前に許す", () => {
    const [table] = find("AWS::DynamoDB::GlobalTable");
    const policies = find("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayEquals([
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
          {
            Effect: "Allow",
            Action: [
              "dynamodb:Query",
              "dynamodb:PutItem",
              "dynamodb:UpdateItem",
              "dynamodb:DeleteItem",
            ],
            Resource: { "Fn::GetAtt": [table?.[0], "Arn"] },
          },
        ]),
      },
    });
    expect(policies).toHaveLength(1);
    const [revision] = find("AWS::Lambda::WebFunctionRevision");
    expect(revision?.[1].DependsOn).toContain(policies[0]?.[0]);
  });

  test("ログは、どれも 1 か月で消す", () => {
    const all = find("AWS::Logs::LogGroup");
    expect(all).toHaveLength(2);
    expect(find("AWS::Logs::LogGroup", { RetentionInDays: 30 })).toEqual(all);
  });

  test("Lambda が期限なしで作る前に、サーバーのログの写し（.local）を作っておく", () => {
    const [group] = find("AWS::Logs::LogGroup", {
      LogGroupName: "tre-mcp-apps",
    });
    const [copy] = find("AWS::Logs::LogGroup", {
      LogGroupName: "tre-mcp-apps.local",
    });
    const [revision] = find("AWS::Lambda::WebFunctionRevision");
    expect(JSON.stringify(revision?.[1].Properties)).toContain(
      JSON.stringify({ LogGroup: { Ref: group?.[0] } }),
    );
    expect(revision?.[1].DependsOn).toContain(copy?.[0]);
  });

  test("デプロイを助ける Lambda も、期限のあるログに書く", () => {
    const [group] = find("AWS::Logs::LogGroup", {
      LogGroupName: "tre-mcp-apps",
    });
    const functions = find("AWS::Lambda::Function");
    expect(functions).toHaveLength(2);
    for (const [, { Properties }] of functions) {
      expect(Properties.LoggingConfig).toEqual({
        LogGroup: { Ref: group?.[0] },
      });
    }
  });
});
