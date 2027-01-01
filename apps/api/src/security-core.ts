import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FindingSeverity } from '@devpilot/shared';

/**
 * Phase 5 pure helpers: npm dependency parsing, CycloneDX SBOM, OSV mapping,
 * external scanner report normalization (Semgrep/Trivy/Gitleaks/ZAP import —
 * the tools themselves are NOT bundled; reports are imported), and the SSRF
 * guard used by API monitoring. No claim of complete security is made
 * anywhere: these are point-in-time checks against known data.
 */

export interface NpmPackage { name: string; version: string; dev: boolean }
export interface FindingInput {
  source: string; category: string; title: string; description: string;
  severity: FindingSeverity; cveId: string | null;
  packageName: string | null; packageVersion: string | null; fixedVersion: string | null;
  filePath: string | null; line: number | null; evidence: string;
}
const finding = (p: Partial<FindingInput> & { title: string }): FindingInput => ({
  source: 'unknown', category: 'general', description: '', severity: 'medium',
  cveId: null, packageName: null, packageVersion: null, fixedVersion: null,
  filePath: null, line: null, evidence: '', ...p,
});

// ------------------------------------------------------------- npm parsing
/** Parse package-lock.json (v1/v2/v3) or package.json into a package list. */
export function parseNpmDependencies(content: string): { packages: NpmPackage[]; kind: 'lockfile' | 'package.json'; rootName: string } {
  let json: Record<string, unknown>;
  try { json = JSON.parse(content) as Record<string, unknown>; }
  catch { throw new Error('content is not valid JSON (expected package.json or package-lock.json)'); }
  const rootName = typeof json.name === 'string' ? json.name : 'application';
  const out = new Map<string, NpmPackage>();
  const add = (name: string, version: unknown, dev = false) => {
    if (typeof version !== 'string' || !name) return;
    const clean = version.replace(/^[\^~>=<\s]+/, '').split(' ')[0].replace(/\.x$/, '.0');
    if (!/^\d+\.\d+\.\d+/.test(clean)) return; // skip git/url/workspace ranges: cannot OSV-match honestly
    const key = `${name}@${clean}`;
    if (!out.has(key)) out.set(key, { name, version: clean, dev });
  };
  const packages = json.packages as Record<string, { version?: string; dev?: boolean }> | undefined;
  if (packages && typeof packages === 'object') {
    for (const [path, meta] of Object.entries(packages)) {
      if (!path || !meta?.version) continue;
      const name = path.split('node_modules/').pop() ?? '';
      add(name, meta.version, Boolean(meta.dev));
    }
    return { packages: [...out.values()], kind: 'lockfile', rootName };
  }
  const depsV1 = json.dependencies as Record<string, { version?: string; dev?: boolean; dependencies?: Record<string, { version?: string }> }> | undefined;
  const isLockV1 = typeof json.lockfileVersion === 'number' && depsV1 && Object.values(depsV1).some((d) => d && typeof d === 'object' && 'version' in d);
  if (isLockV1) {
    const walk = (deps: typeof depsV1) => {
      for (const [name, meta] of Object.entries(deps ?? {})) {
        add(name, meta?.version, Boolean(meta?.dev));
        if (meta?.dependencies) walk(meta.dependencies as typeof depsV1);
      }
    };
    walk(depsV1);
    return { packages: [...out.values()], kind: 'lockfile', rootName };
  }
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = json[field] as Record<string, string> | undefined;
    if (deps && typeof deps === 'object') {
      for (const [name, range] of Object.entries(deps)) add(name, range, field === 'devDependencies');
    }
  }
  if (!out.size) throw new Error('no npm dependencies found (expected package.json or package-lock.json)');
  return { packages: [...out.values()], kind: 'package.json', rootName };
}

/** CycloneDX 1.5 SBOM from a parsed package list. */
export function buildSbom(packages: NpmPackage[], rootName: string, serial: string) {
  return {
    bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: `urn:uuid:${serial}`, version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [{ vendor: 'FutureMind.ps', name: 'DevPilot AI', version: '0.1.0' }],
      component: { type: 'application', name: rootName },
    },
    components: packages.map((p) => ({
      type: 'library', name: p.name, version: p.version,
      purl: `pkg:npm/${p.name.startsWith('@') ? `%40${p.name.slice(1)}` : p.name}@${p.version}`,
      scope: p.dev ? 'optional' : 'required',
    })),
  };
}

// --------------------------------------------------------------------- OSV
export function severityFromText(v: unknown): FindingSeverity {
  const s = String(v ?? '').toLowerCase();
  if (s.includes('critical')) return 'critical';
  if (s.includes('high')) return 'high';
  if (s.includes('moderate') || s.includes('medium')) return 'medium';
  if (s.includes('low')) return 'low';
  return 'medium';
}
export function severityFromCvss(score: number): FindingSeverity {
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return 'info';
}
/** Extract a base score from a CVSS v3 vector's stored score if present in text. */
function cvssScore(vuln: Record<string, unknown>): number | null {
  const sev = vuln.severity as Array<{ type?: string; score?: string }> | undefined;
  for (const s of sev ?? []) {
    const m = String(s.score ?? '').match(/(\d+\.\d+)\s*$/);
    if (m) return Number(m[1]);
    const bare = Number(s.score);
    if (Number.isFinite(bare) && bare > 0 && bare <= 10) return bare;
  }
  return null;
}
export function mapOsvVuln(vuln: Record<string, unknown>, pkg: NpmPackage): FindingInput {
  const aliases = (vuln.aliases as string[] | undefined) ?? [];
  const cve = aliases.find((a) => a.startsWith('CVE-')) ?? (String(vuln.id ?? '').startsWith('CVE-') ? String(vuln.id) : null);
  const dbSpecific = (vuln.database_specific ?? {}) as Record<string, unknown>;
  const score = cvssScore(vuln);
  const severity = dbSpecific.severity ? severityFromText(dbSpecific.severity)
    : score !== null ? severityFromCvss(score) : 'medium';
  let fixed: string | null = null;
  for (const aff of (vuln.affected as Array<Record<string, unknown>> | undefined) ?? []) {
    for (const range of (aff.ranges as Array<Record<string, unknown>> | undefined) ?? []) {
      for (const ev of (range.events as Array<Record<string, string>> | undefined) ?? []) {
        if (ev.fixed) fixed = ev.fixed;
      }
    }
  }
  return finding({
    source: 'osv', category: 'dependency',
    title: `${pkg.name}@${pkg.version}: ${String(vuln.summary ?? vuln.id ?? 'known vulnerability')}`.slice(0, 300),
    description: String(vuln.details ?? vuln.summary ?? '').slice(0, 2000),
    severity, cveId: cve, packageName: pkg.name, packageVersion: pkg.version,
    fixedVersion: fixed, evidence: `OSV ${String(vuln.id ?? '')}${score !== null ? ` CVSS ${score}` : ''}`,
  });
}

/**
 * Query OSV (api.osv.dev by default; OSV_API_BASE_URL overrides for tests).
 * Throws on network/HTTP failure so callers can surface an explicit fallback
 * instead of silently reporting "no vulnerabilities".
 */
export async function queryOsv(packages: NpmPackage[], baseUrl = process.env.OSV_API_BASE_URL ?? 'https://api.osv.dev'): Promise<FindingInput[]> {
  const findings: FindingInput[] = [];
  const detailCache = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < packages.length; i += 100) {
    const chunk = packages.slice(i, i + 100);
    const res = await fetch(`${baseUrl}/v1/querybatch`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries: chunk.map((p) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version })) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`OSV querybatch HTTP ${res.status}`);
    const data = await res.json() as { results?: Array<{ vulns?: Array<{ id: string }> }> };
    for (let j = 0; j < chunk.length; j++) {
      for (const v of data.results?.[j]?.vulns ?? []) {
        if (!detailCache.has(v.id)) {
          if (detailCache.size >= 200) continue;
          const d = await fetch(`${baseUrl}/v1/vulns/${encodeURIComponent(v.id)}`, { signal: AbortSignal.timeout(20_000) });
          if (!d.ok) throw new Error(`OSV vuln ${v.id} HTTP ${d.status}`);
          detailCache.set(v.id, await d.json() as Record<string, unknown>);
        }
        findings.push(mapOsvVuln(detailCache.get(v.id)!, chunk[j]));
      }
    }
  }
  return findings;
}

// ------------------------------------------- external report normalization
const sev4 = (v: unknown): FindingSeverity => {
  const s = String(v ?? '').toLowerCase();
  if (s === 'error' || s === 'critical') return 'critical';
  if (s === 'warning' || s === 'high') return 'high';
  if (s === 'info' || s === 'informational') return 'info';
  return severityFromText(s);
};
export function parseExternalReport(tool: string, report: unknown): FindingInput[] {
  const r = (typeof report === 'string' ? JSON.parse(report) : report) as Record<string, unknown>;
  if (!r || typeof r !== 'object') throw new Error('report must be a JSON object');
  const out: FindingInput[] = [];
  if (tool === 'semgrep') {
    for (const item of (r.results as Array<Record<string, unknown>> | undefined) ?? []) {
      const extra = (item.extra ?? {}) as Record<string, unknown>;
      const start = (item.start ?? {}) as Record<string, unknown>;
      out.push(finding({
        source: 'semgrep', category: 'sast',
        title: String(item.check_id ?? 'Semgrep finding').slice(0, 300),
        description: String(extra.message ?? '').slice(0, 2000),
        severity: sev4(extra.severity),
        filePath: typeof item.path === 'string' ? item.path : null,
        line: typeof start.line === 'number' ? start.line : null,
        evidence: String(extra.lines ?? '').slice(0, 300),
      }));
    }
  } else if (tool === 'trivy') {
    for (const result of (r.Results as Array<Record<string, unknown>> | undefined) ?? []) {
      for (const v of (result.Vulnerabilities as Array<Record<string, unknown>> | undefined) ?? []) {
        out.push(finding({
          source: 'trivy', category: 'dependency',
          title: `${String(v.PkgName ?? '')}@${String(v.InstalledVersion ?? '')}: ${String(v.Title ?? v.VulnerabilityID ?? '')}`.slice(0, 300),
          description: String(v.Description ?? '').slice(0, 2000),
          severity: sev4(v.Severity),
          cveId: String(v.VulnerabilityID ?? '').startsWith('CVE-') ? String(v.VulnerabilityID) : null,
          packageName: typeof v.PkgName === 'string' ? v.PkgName : null,
          packageVersion: typeof v.InstalledVersion === 'string' ? v.InstalledVersion : null,
          fixedVersion: typeof v.FixedVersion === 'string' && v.FixedVersion ? v.FixedVersion.split(',')[0].trim() : null,
          filePath: typeof result.Target === 'string' ? result.Target : null,
          evidence: `Trivy ${String(v.VulnerabilityID ?? '')}`,
        }));
      }
      for (const s of (result.Secrets as Array<Record<string, unknown>> | undefined) ?? []) {
        out.push(finding({
          source: 'trivy', category: 'secret',
          title: `Secret detected: ${String(s.Title ?? s.RuleID ?? '')}`.slice(0, 300),
          severity: sev4(s.Severity ?? 'critical'),
          filePath: typeof result.Target === 'string' ? result.Target : null,
          line: typeof s.StartLine === 'number' ? s.StartLine : null,
          evidence: 'redacted by importer',
        }));
      }
    }
  } else if (tool === 'gitleaks') {
    const items = Array.isArray(r) ? r : ((r as { findings?: unknown[] }).findings ?? []);
    for (const item of items as Array<Record<string, unknown>>) {
      out.push(finding({
        source: 'gitleaks', category: 'secret',
        title: `Secret detected: ${String(item.Description ?? item.RuleID ?? 'gitleaks finding')}`.slice(0, 300),
        description: `Rule ${String(item.RuleID ?? '')} — rotate the credential if real.`,
        severity: 'critical',
        filePath: typeof item.File === 'string' ? item.File : null,
        line: typeof item.StartLine === 'number' ? item.StartLine : null,
        evidence: 'redacted by importer',
      }));
    }
  } else if (tool === 'zap') {
    const sites = (r.site as Array<Record<string, unknown>> | undefined) ?? [];
    for (const site of sites) {
      for (const alert of (site.alerts as Array<Record<string, unknown>> | undefined) ?? []) {
        const risk = String(alert.riskdesc ?? alert.risk ?? '').toLowerCase();
        out.push(finding({
          source: 'zap', category: 'dast',
          title: String(alert.name ?? alert.alert ?? 'ZAP alert').slice(0, 300),
          description: String(alert.desc ?? alert.description ?? '').replace(/<[^>]+>/g, '').slice(0, 2000),
          severity: risk.startsWith('high') ? 'high' : risk.startsWith('medium') ? 'medium' : risk.startsWith('low') ? 'low' : 'info',
          cveId: typeof alert.cweid === 'string' && alert.cweid !== '-1' ? `CWE-${alert.cweid}` : null,
          evidence: String((alert.instances as Array<Record<string, unknown>> | undefined)?.[0]?.uri ?? site['@name'] ?? '').slice(0, 300),
        }));
      }
    }
  } else {
    throw new Error(`unsupported tool: ${tool} (expected semgrep|trivy|gitleaks|zap)`);
  }
  return out.slice(0, 1000);
}

// ---------------------------------------------------------------- SSRF guard
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog']);
export function isPrivateOrReservedIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fe8') || lower.startsWith('fe9') ||
    lower.startsWith('fea') || lower.startsWith('feb') || lower.startsWith('fc') || lower.startsWith('fd') ||
    lower.startsWith('::ffff:127.') || lower.startsWith('::ffff:10.') || lower.startsWith('::ffff:192.168.') ||
    lower.startsWith('::ffff:169.254.');
}
export function isMetadataIp(ip: string): boolean {
  return ip === '169.254.169.254' || ip === 'fd00:ec2::254' || ip === '100.100.100.200';
}
/**
 * Validate a monitor URL before any request. Metadata endpoints are always
 * blocked; private/reserved ranges are blocked unless allowPrivate is set
 * (operator opt-in, intended for local development only — the service only
 * passes it outside production). DNS is resolved and every answer checked;
 * callers must re-validate each redirect hop. (Residual TOCTOU between DNS
 * check and connect is documented in SECURITY.md.)
 */
export async function assertUrlAllowed(rawUrl: string, allowPrivate: boolean): Promise<URL> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('url is not a valid URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http/https URLs can be monitored');
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (METADATA_HOSTS.has(host)) throw new Error('cloud metadata endpoints are blocked');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    if (!allowPrivate) throw new Error('local/internal hosts are blocked (set MONITOR_ALLOW_PRIVATE=1 outside production to allow)');
    return url;
  }
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (!addresses.length) throw new Error(`DNS resolution returned no addresses for ${host}`);
  for (const ip of addresses) {
    if (isMetadataIp(ip)) throw new Error('cloud metadata endpoints are blocked');
    if (isPrivateOrReservedIp(ip) && !allowPrivate) {
      throw new Error(`host resolves to a private/reserved address (${ip}); blocked`);
    }
  }
  return url;
}
