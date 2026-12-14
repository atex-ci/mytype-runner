// node --test scripts/check-certs.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkCerts, dnsCertificates, domainHosts, uncoveredHosts } from './check-certs.mjs'
import { system } from './aws-test-helpers.mjs'
import { accountRoleFor } from './provision-aws.mjs'

const config = {
  TARGET: 'convox',
  CONVOX_RACK: 'atex-development/atex-dev',
  CONVOX_APP: 'contributor-unione-sarda-staging',
  DOMAINS:
    'portal:contributor.unionesarda.staging.atexcloud.io,keycloak:auth.contributor.unionesarda.staging.atexcloud.io',
}

const certificate = (arn, names, method = 'DNS') => ({
  CertificateArn: arn,
  DomainName: names[0],
  SubjectAlternativeNames: names,
  DomainValidationOptions: names.map((DomainName) => ({ DomainName, ValidationMethod: method })),
})

/** ACM of an account holding these issued certificates, recording the calls; credentials of the install's role. */
const acm = (...certificates) => withCredentials(true, ...certificates)

const withCredentials = (credentials, ...certificates) => {
  const calls = []
  return {
    calls,
    tryJson: (args) => {
      calls.push(args.join(' '))
      return credentials ? { Account: '614675827434' } : undefined
    },
    json: (args) => {
      calls.push(args.join(' '))
      if (args[1] === 'list-certificates') {
        return { CertificateSummaryList: certificates.map(({ CertificateArn }) => ({ CertificateArn })) }
      }
      return { Certificate: certificates.find(({ CertificateArn }) => CertificateArn === args.at(-1)) }
    },
  }
}

describe('domainHosts', () => {
  it('is the hosts of DOMAINS, none without it', () => {
    assert.deepEqual(domainHosts(config), [
      'contributor.unionesarda.staging.atexcloud.io',
      'auth.contributor.unionesarda.staging.atexcloud.io',
    ])
    assert.deepEqual(domainHosts({}), [])
  })
})

describe('uncoveredHosts', () => {
  it('counts a certificate for the host or its wildcard, never a wildcard two levels up', () => {
    const hosts = domainHosts(config)
    assert.deepEqual(uncoveredHosts(hosts, [[hosts[0]], ['*.contributor.unionesarda.staging.atexcloud.io']]), [])
    assert.deepEqual(uncoveredHosts(hosts, [['*.unionesarda.staging.atexcloud.io']]), [hosts[1]])
  })
})

describe('dnsCertificates', () => {
  it('leaves out a certificate with a name validated by email', () => {
    const aws = acm(
      certificate('arn:1', ['contributor.unionesarda.staging.atexcloud.io']),
      certificate('arn:2', ['auth.contributor.unionesarda.staging.atexcloud.io'], 'EMAIL')
    )
    assert.deepEqual(dnsCertificates(aws), [['contributor.unionesarda.staging.atexcloud.io']])
    assert.equal(aws.calls[0], 'acm list-certificates --certificate-statuses ISSUED')
  })
})

describe('checkCerts', () => {
  it('passes when every host has a certificate validated by DNS', () => {
    const aws = acm(
      certificate('arn:1', ['contributor.unionesarda.staging.atexcloud.io']),
      certificate('arn:2', ['auth.contributor.unionesarda.staging.atexcloud.io'])
    )
    assert.equal(checkCerts(config, aws), undefined)
  })

  it('stops the install naming the hosts without one and the way out', () => {
    const aws = acm(certificate('arn:2', ['auth.contributor.unionesarda.staging.atexcloud.io'], 'EMAIL'))
    assert.throws(
      () => checkCerts(config, aws),
      /No certificate validated by DNS covers contributor\.unionesarda\.staging\.atexcloud\.io, auth\.contributor\.unionesarda\.staging\.atexcloud\.io in the account of atex-development\/atex-dev: request one per host in ACM .* validation method DNS/
    )
  })

  it('reads nothing without DOMAINS', () => {
    const aws = acm()
    assert.equal(checkCerts({ ...config, DOMAINS: '' }, aws), undefined)
    assert.deepEqual(aws.calls, [])
  })

  it('warns, reading no certificate, when the account has not deployed the role', () => {
    const aws = withCredentials(false)
    const warning = checkCerts({ ...config, CONVOX_RACK: 'atex-cloud/newsbeat-prod' }, aws)
    assert.match(warning, /certificates of atex-cloud\/newsbeat-prod are not checked/)
    assert.deepEqual(aws.calls, ['sts get-caller-identity'])
  })
})

describe('accountRoleFor', () => {
  const systemOf = () => system()

  it("is the role of the rack's account, not required, for custom domains without PROVISION", () => {
    assert.deepEqual(accountRoleFor(config, systemOf), {
      role: 'arn:aws:iam::614675827434:role/mytype-runner-install',
      region: 'eu-west-1',
      account: '614675827434',
      required: false,
    })
  })

  it('is required when there is something to provision', () => {
    assert.equal(accountRoleFor({ ...config, PROVISION: 'database' }, systemOf).required, true)
  })

  it('asks Convox nothing without DOMAINS or PROVISION', () => {
    assert.equal(
      accountRoleFor({ ...config, DOMAINS: '' }, () => assert.fail('Convox was asked')),
      undefined
    )
  })
})
