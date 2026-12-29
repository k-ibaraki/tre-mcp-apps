import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

/** Secrets Manager から値を読む。値はエラーにもログにも出さない */
export async function readSecret(id: string): Promise<string> {
  const { SecretString } = await new SecretsManagerClient().send(
    new GetSecretValueCommand({ SecretId: id }),
  );
  if (!SecretString) throw new Error(`シークレット ${id} に値が無い`);
  return SecretString;
}
