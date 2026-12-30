// This constant occurs only in a lazy client chunk. Rspack supplies the exact
// bytes from the operator's catalog. No user-controlled URL is consulted.
declare const __AFFINE_DEPLOYMENT_PACK__: string;

export function deploymentPack(): unknown {
  return JSON.parse(__AFFINE_DEPLOYMENT_PACK__);
}
