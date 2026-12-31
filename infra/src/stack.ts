import {
  CfnOutput,
  type CfnResource,
  Duration,
  RemovalPolicy,
  Stack,
} from "aws-cdk-lib";
import { AttributeType, TableV2 } from "aws-cdk-lib/aws-dynamodb";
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

/** サーバーのログの名前。Lambda は、この名前に .local を付けた写しにも書く */
const LOG_NAME = "tre-mcp-apps";

/**
 * codeDir は、サーバーをまとめた index.mjs、画面の home.html、スキルの skills があるフォルダ。
 * deployedAt は、デプロイのたびに変わる値。同じだとサーバーが作り直されず、入れ替えたシークレットが読まれない
 */
export function createStack(
  scope: Construct,
  parameter: Parameter,
  codeDir: string,
  deployedAt: string,
): Stack {
  const stack = new Stack(scope, "TreMcpApps", {
    env: { account: parameter.account, region: "ap-northeast-1" },
  });

  const createLog = (id: string, logGroupName: string) =>
    new LogGroup(stack, id, {
      logGroupName,
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  const logGroup = createLog("ServerLog", LOG_NAME);
  const localLog = createLog("ServerLocalLog", `${LOG_NAME}.local`);
  // キーを変えるときは、server/scripts/local-dynamodb.ts も合わせる
  const table = new TableV2(stack, "Table", {
    partitionKey: { name: "pk", type: AttributeType.STRING },
    sortKey: { name: "sk", type: AttributeType.STRING },
    // 下書きを、期限が来たら消す。名前は server/src/records.ts に合わせる
    timeToLiveAttribute: "expiresAt",
    // 資料から入れた実績は集め直せないので、誤って消えないようにする
    removalPolicy: RemovalPolicy.RETAIN,
    deletionProtection: true,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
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
      TABLE_NAME: table.tableName,
    },
    // GitHub から 300 件を読むのに、30 秒では足りない（決定35）
    timeout: Duration.seconds(120),
    logGroup,
    revisionDescription: deployedAt,
  });
  // 先に作らないと、Lambda が期限なしで作る
  server.resourceRevision.node.addDependency(localLog);
  // バケットを空にする Lambda は、CDK が自動で足す。そのままだと、期限の無いログを作る
  const cleaner = stack.node
    .findChild("Custom::S3AutoDeleteObjectsCustomResourceProvider")
    .node.findChild("Handler") as CfnResource;
  cleaner.addPropertyOverride("LoggingConfig", {
    LogGroup: logGroup.logGroupName,
  });
  // サーバーは起動するときにシークレットを読む。権限が付く前に起動すると失敗する
  Secret.fromSecretNameV2(stack, "GitHubClientSecret", SECRET_NAME)
    .grantRead(server)
    .applyBefore(server.resourceRevision);

  // 全 org をまたいで読む Scan は許さない
  table
    .grant(
      server,
      "dynamodb:Query",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
    )
    .applyBefore(server.resourceRevision);

  new CfnOutput(stack, "McpUrl", {
    value: `https://${server.endpoint.domainName}/mcp`,
  });
  return stack;
}
