import { CfnOutput, RemovalPolicy, Stack } from "aws-cdk-lib";
import {
  WebFunction,
  WebFunctionAuthType,
  WebFunctionCode,
  WebFunctionRuntime,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import type { Parameter } from "./parameter.js";

/** GitHub の OAuth App のシークレットの名前。scripts/put-github-secret.sh が先に作る */
export const SECRET_NAME = "tre-mcp-apps/github-client-secret";

/** codeDir は、サーバーをまとめた index.mjs のあるフォルダ */
export function createStack(
  scope: Construct,
  parameter: Parameter,
  codeDir: string,
): Stack {
  const stack = new Stack(scope, "TreMcpApps", {
    env: { account: parameter.account, region: "ap-northeast-1" },
  });

  const logGroup = new LogGroup(stack, "Log", {
    retention: RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const server = new WebFunction(stack, "Server", {
    runtime: WebFunctionRuntime.NODEJS_24_X,
    code: WebFunctionCode.fromAssetToManagedBucket(codeDir, {
      // 省くと、コードを写す Lambda のログが 2 年残る
      copyOptions: { logGroup },
    }),
    entryPoint: "index.mjs",
    // 公開の URL にする。守りは、サーバーのトークンの検証が受け持つ（決定28）
    defaultEndpointAuth: WebFunctionAuthType.APPLICATION_MANAGED,
    environment: {
      GITHUB_CLIENT_ID: parameter.githubClientId,
      GITHUB_CLIENT_SECRET_ID: SECRET_NAME,
      ALLOWED_ORGS: parameter.allowedOrgs,
    },
    logGroup,
  });
  // サーバーは起動するときにシークレットを読む。権限が付く前に起動すると失敗する
  Secret.fromSecretNameV2(stack, "GitHubClientSecret", SECRET_NAME)
    .grantRead(server)
    .applyBefore(server.resourceRevision);

  new CfnOutput(stack, "McpUrl", {
    value: `https://${server.endpoint.domainName}/mcp`,
  });
  return stack;
}
