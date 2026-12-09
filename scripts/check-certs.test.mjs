// node --test scripts/check-certs.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkCerts, dnsCertificates, domainHosts, uncoveredHosts } from './check-certs.mjs'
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

/** ACM of an account holding these issued certificates, recording the calls. */
const acm = (...certificates) => {
  const calls = []
  return {
    calls,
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

  it("warns, reading nothing, on a rack whose account has no role", () => {
    const aws = acm()
    const warning = checkCerts({ ...config, CONVOX_RACK: 'atex-cloud/newsbeat-prod' }, aws)
    assert.match(warning, /certificates of atex-cloud\/newsbeat-prod are not checked/)
    assert.deepEqual(aws.calls, [])
  })
})

describe('accountRoleFor', () => {
  it("is the rack's role for custom domains without PROVISION, nothing on a rack without one", () => {
    assert.deepEqual(accountRoleFor(config), {
      role: 'arn:aws:iam::614675827434:role/mytype-runner-install',
      region: 'eu-west-1',
    })
    assert.equal(accountRoleFor({ ...config, CONVOX_RACK: 'atex-cloud/newsbeat-prod' }), undefined)
    assert.equal(accountRoleFor({ ...config, DOMAINS: '' }), undefined)
  })

  it('still refuses a rack without a role when there is something to provision', () => {
    assert.throws(
      () => accountRoleFor({ ...config, CONVOX_RACK: 'atex-cloud/staging3', PROVISION: 'database' }),
      /no role for it/
    )
  })
})
