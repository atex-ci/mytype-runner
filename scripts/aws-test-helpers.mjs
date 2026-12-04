// A fake AWS account for the tests of provision-aws.mjs and prepare-app.mjs
import assert from 'node:assert/strict'

export const CLUSTER_ARN = 'arn:aws:rds:eu-west-1:614675827434:cluster:dev-racks-postgres'
export const PROVISIONER_ARN = 'arn:aws:secretsmanager:eu-west-1:614675827434:secret:racks-postgres/dev-racks-postgres/provisioner-x'

/**
 * An AWS account with the rack's stack, the racks' Postgres of its VPC (and one of another VPC, and one untagged),
 * the provisioner's secret and whatever the install creates: the secrets, the roles and databases, the stacks.
 */
export const account = ({ secrets = {}, roles = [], databases = [] } = {}) => {
  const state = { secrets: { ...secrets }, roles: [...roles], databases: [...databases], calls: [], statements: [] }
  const cluster = (id, vpcGroup, tagged) => ({
    DBClusterIdentifier: id,
    DBClusterArn: `arn:aws:rds:eu-west-1:614675827434:cluster:${id}`,
    DBSubnetGroup: vpcGroup,
    Endpoint: `${id}.cluster-abc.eu-west-1.rds.amazonaws.com`,
    Port: 5432,
    TagList: tagged ? [{ Key: 'atex:racks-postgres', Value: 'true' }] : [],
  })
  const stacks = {
    'atex-dev': {
      Outputs: [
        { OutputKey: 'RouterHost', OutputValue: 'atex-Route-1VIM60JZT7VDC-2038118370.eu-west-1.convox.site' },
        { OutputKey: 'Vpc', OutputValue: 'vpc-dev' },
      ],
    },
  }
  const answer = (args, input) => {
    const [service, command] = args
    const option = (name) => args[args.indexOf(name) + 1]
    state.calls.push([`${service} ${command}`, input])
    switch (`${service} ${command}`) {
      case 'cloudformation describe-stacks':
        return { Stacks: [stacks[option('--stack-name')]] }
      case 'cloudformation deploy': {
        const parameters = Object.fromEntries(
          args.filter((arg) => /^(BucketName|Environment)=/.test(arg)).map((arg) => arg.split('='))
        )
        stacks[option('--stack-name')] = {
          Outputs: [
            { OutputKey: 'BucketName', OutputValue: parameters.BucketName },
            {
              OutputKey: 'PolicyArn',
              OutputValue: `arn:aws:iam::614675827434:policy/mytype-runner/${parameters.Environment}-access`,
            },
          ],
        }
        return {}
      }
      case 'rds describe-db-clusters':
        return {
          DBClusters: [
            cluster('dev-racks-postgres', 'group-dev', true),
            cluster('other-racks-postgres', 'group-other', true),
            cluster('untagged', 'group-dev', false),
          ],
        }
      case 'rds describe-db-subnet-groups':
        return { DBSubnetGroups: [{ VpcId: option('--db-subnet-group-name') === 'group-dev' ? 'vpc-dev' : 'vpc-other' }] }
      case 'secretsmanager describe-secret': {
        const id = option('--secret-id')
        if (id.endsWith('/provisioner')) {
          return { ARN: PROVISIONER_ARN }
        }
        return state.secrets[id] ? { ARN: `arn:${id}` } : undefined
      }
      case 'secretsmanager get-secret-value':
        return { SecretString: state.secrets[option('--secret-id')] }
      case 'secretsmanager create-secret':
        state.secrets[option('--name')] = input.SecretString
        return {}
      case 'rds-data execute-statement': {
        state.statements.push(input)
        const role = /rolname = '(\w+)'/.exec(input.sql)?.[1]
        const db = /datname = '(\w+)'/.exec(input.sql)?.[1]
        if (role || db) {
          const found = role ? state.roles.includes(role) : state.databases.includes(db)
          return { records: [[{ longValue: found ? 1 : 0 }]] }
        }
        const created = /^CREATE (ROLE|DATABASE) (\w+)/.exec(input.sql)
        if (created) {
          state[created[1] === 'ROLE' ? 'roles' : 'databases'].push(created[2])
        }
        return {}
      }
      default:
        throw new Error(`unexpected aws ${args.join(' ')}`)
    }
  }
  const aws = {
    run: (args) => void answer(args),
    json: (args) => answer(args) ?? assert.fail(`aws ${args.join(' ')} failed`),
    tryJson: (args) => answer(args),
    runWithFile: (args, input) => void answer(args, input),
    jsonWithFile: (args, input) => answer(args, input),
  }
  return { state, aws }
}
