// The AWS account and region of a Convox rack, read from Convox itself: the outputs of the rack's stack, which
// `convox api get /system` lists (StackId, the ARN of the stack, names the account; AwsRegion its region). The role
// the install assumes there is always the one cloudformation/install-role.yaml creates, so no rack has to be listed
// anywhere: a rack whose account has not deployed that stack yet is refused by AWS when the role is assumed.
import { spawnSync } from 'node:child_process'

export const CONVOX_LOGIN =
  'test -n "$CONVOX_TOKEN" || { echo "CONVOX_TOKEN is required" >&2; exit 1; }; convox login console.convox.com --token "$CONVOX_TOKEN"'

// The name cloudformation/install-role.yaml gives the role, in every account
export const INSTALL_ROLE_NAME = 'mytype-runner-install'

const STACK_ARN = /^arn:aws[\w-]*:cloudformation:([a-z0-9-]+):(\d{12}):stack\//

const fail = (message) => {
  throw new Error(message)
}

/** The account and the region of a rack, from what `convox api get /system` answers for it. */
export const rackAccount = (rack, system) => {
  const outputs = system?.outputs ?? {}
  const arn = STACK_ARN.exec(outputs.StackId ?? '')
  if (!arn) {
    fail(`Convox lists no stack of ${rack} (outputs.StackId of convox api get /system): its AWS account is unknown`)
  }
  return { account: arn[2], region: outputs.AwsRegion || system.region || arn[1] }
}

/** The role the install assumes in the account of a rack, and its region. */
export const installRoleOf = (rack, system) => {
  const { account, region } = rackAccount(rack, system)
  return { role: `arn:aws:iam::${account}:role/${INSTALL_ROLE_NAME}`, region, account }
}

/**
 * What Convox answers about a rack (`convox api get /system --rack <rack>`), with the token of CONVOX_TOKEN. The rack
 * reaches the command through the environment, never through the shell line.
 */
export const convoxSystem = (rack, { env = process.env, err = process.stderr } = {}) => {
  const result = spawnSync('bash', ['-c', `${CONVOX_LOGIN} >/dev/null && convox api get /system --rack "$RACK"`], {
    env: { ...env, RACK: rack },
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    err.write(result.stderr ?? '')
    fail(`Convox could not describe the rack ${rack} (see above)`)
  }
  return JSON.parse(result.stdout)
}
