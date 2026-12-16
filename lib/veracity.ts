import { randomUUID } from 'node:crypto';
import { readWebPage, type WebSnapshot } from './web.ts';
import type { Workspace } from './types.ts';
import type { VerificationEvidence, VerificationReport } from './v2-types.ts';

type OfficialSource = { domain: string; organizations: string[] };

const configuredOfficialSources = (): OfficialSource[] =>
  (process.env.ZHIQI_OFFICIAL_SOURCE_DOMAINS || '')
    .split(';')
    .map((entry) => {
      const [rawDomain, rawOrganizations = ''] = entry.split('=', 2);
      return {
        domain: rawDomain
          .trim()
          .toLowerCase()
          .replace(/^\.+|\.+$/g, ''),
        organizations: rawOrganizations
          .split('|')
          .map((name) => name.trim())
          .filter(Boolean),
      };
    })
    .filter((entry) => entry.domain && entry.organizations.length);

function matchingOfficialSource(host: string, sources: OfficialSource[]) {
  return sources.find((entry) => host === entry.domain || host.endsWith(`.${entry.domain}`));
}

function documentType(mime: string, hasUrl: boolean): VerificationReport['sourceType'] {
  if (hasUrl) return 'web';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  return 'text';
}

function expiredDeadline(workspace: Workspace, documentId: string, now: Date) {
  return workspace.fields.some((field) => {
    if (field.type !== 'date' || field.source.documentId !== documentId || !field.date)
      return false;
    if (!/截止|提交|报名|申报|受理|报名时间/i.test(`${field.label} ${field.value}`)) return false;
    const date = new Date(`${field.date}T23:59:59+08:00`);
    return Number.isFinite(date.getTime()) && date.getTime() < now.getTime();
  });
}

export function assessVerificationText(
  text: string,
  sourceUrl: string,
  officialSource: OfficialSource | undefined,
  expired: boolean,
) {
  const evidence: VerificationEvidence[] = [];
  const riskyPayment =
    /(?:转账|汇款|缴费|交费|报名费|保证金).{0,30}(?:个人|私人|微信|支付宝|银行卡|账户)|(?:个人|私人).{0,20}(?:收款|账户|转账|汇款)/i.test(
      text,
    );
  if (riskyPayment) {
    evidence.push({
      code: 'personal_payment_request',
      label: '出现向个人账户付款的风险提示',
      severity: 'risk',
      detail: '通知文字包含费用与个人收款相关表述，请通过主办单位公开渠道独立核实。',
      sourceUrl,
    });
  }
  const hasOrganizer = /主办单位|主办方|承办单位|承办方|发布单位|举办单位/.test(text);
  if (!hasOrganizer) {
    evidence.push({
      code: 'missing_organizer',
      label: '未识别到主办或发布单位',
      severity: 'warning',
      detail: '未能从抓取到的通知正文中识别主办或发布单位。',
      sourceUrl,
    });
  }
  const hasContact =
    /(?:1[3-9]\d{9}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|联系电话|联系邮箱|联系方式|联系人)/.test(text);
  if (!hasContact) {
    evidence.push({
      code: 'missing_contact',
      label: '未识别到公开联系方式',
      severity: 'warning',
      detail: '未能从抓取到的通知正文中识别公开联系方式。',
      sourceUrl,
    });
  }
  if (
    /(?:只|仅)(?:能|可)?(?:通过)?(?:微信|QQ|私信|私聊)(?:联系|报名|咨询)|添加个人微信|私聊报名/i.test(
      text,
    )
  ) {
    evidence.push({
      code: 'private_contact_only',
      label: '报名或联系渠道仅指向私聊',
      severity: 'warning',
      detail: '通知内容以私聊作为主要联系或报名渠道，请从主办单位公开渠道交叉确认。',
      sourceUrl,
    });
  }
  if (expired) {
    evidence.push({
      code: 'deadline_passed',
      label: '通知截止日期已过',
      severity: 'risk',
      detail: '已提取的明确截止日期早于当前时间，请确认通知是否仍有效。',
      sourceUrl,
    });
  }
  const organizer = text.match(
    /(?:主办单位|主办方|承办单位|承办方|发布单位|举办单位)\s*[：:]\s*([^\n。；;，,]{2,50})/,
  );
  const organizerMatches = Boolean(
    officialSource &&
    organizer &&
    officialSource.organizations.some((name) =>
      organizer[1].toLowerCase().includes(name.toLowerCase()),
    ),
  );
  const organizerConflicts = Boolean(officialSource && organizer && !organizerMatches);
  if (officialSource && organizerMatches) {
    evidence.push({
      code: 'organization_domain_match',
      label: '来源域名与配置的主办单位匹配',
      severity: 'info',
      detail: '域名与通知正文中的主办单位均匹配部署方配置；这不等同于对活动内容的背书。',
      sourceUrl,
    });
  } else if (organizerConflicts) {
    evidence.push({
      code: 'organization_domain_mismatch',
      label: '通知主办单位与来源域名配置不匹配',
      severity: 'risk',
      detail: '正文识别到的主办单位与该域名配置的单位不一致，请通过官方渠道核实。',
      sourceUrl,
    });
  } else {
    evidence.push({
      code: officialSource ? 'organizer_unconfirmed' : 'no_allowlisted_official_source',
      label: officialSource ? '未能确认通知中的主办单位' : '未匹配到已配置的官方域名与主办单位',
      severity: 'warning',
      detail: officialSource
        ? '当前正文没有能与配置单位匹配的主办单位信息。'
        : '当前部署没有可匹配此来源域名及主办单位的记录。',
      sourceUrl,
    });
  }
  return {
    evidence,
    risky: riskyPayment || expired || organizerConflicts,
    official: Boolean(officialSource && organizerMatches),
  };
}

/** Verify only a document already attached to the authorized workspace. No client URL is fetched. */
export async function verifyNoticeSource(
  workspace: Workspace,
  documentId: string,
  options: {
    reader?: (url: string) => Promise<WebSnapshot>;
    officialSources?: OfficialSource[];
    now?: Date;
  } = {},
): Promise<VerificationReport> {
  const document = workspace.documents.find((item) => item.id === documentId);
  if (!document) throw new Error('通知不存在');
  const now = options.now || new Date();
  const checkedAt = now.toISOString();
  const base = {
    id: randomUUID(),
    documentId,
    sourceType: documentType(document.mime, Boolean(document.url)),
    checkedAt,
    limitations: [
      '自动核验仅检查公开页面可达性、部署方配置的域名与主办单位映射和明确风险关键词，不代表对活动内容背书。',
      '当前没有仿冒域名数据库或权威赛事目录，未匹配域名和主办单位配置时不会标为官方。',
    ],
  } satisfies Omit<VerificationReport, 'verdict' | 'evidence'>;

  if (document.sourceKind === 'meeting-note') {
    return {
      ...base,
      verdict: 'unverified',
      evidence: [
        {
          code: 'meeting_note_only',
          label: '会议速记是补充来源',
          severity: 'warning',
          detail: '请向主办方核对会议口述的时间、材料或资格要求。',
        },
      ],
    };
  }

  if (!document.url) {
    const imageOnly = document.mime.startsWith('image/');
    return {
      ...base,
      verdict: 'unverified',
      evidence: [
        {
          code: imageOnly ? 'screenshot_only' : 'no_public_source_url',
          label: imageOnly ? '图片没有可核验的公开来源链接' : '通知没有可核验的公开来源链接',
          severity: 'warning',
          detail: '当前只能核对已导入内容，无法据此确认发布主体。',
        },
      ],
    };
  }

  try {
    // readWebPage repeats protocol, DNS, private-address, redirect and size checks on every request.
    const snapshot = await (options.reader || readWebPage)(document.url);
    const host = new URL(snapshot.url).hostname.toLowerCase();
    const sources = options.officialSources || configuredOfficialSources();
    const officialSource = matchingOfficialSource(host, sources);
    const assessed = assessVerificationText(
      snapshot.text,
      snapshot.url,
      officialSource,
      expiredDeadline(workspace, documentId, now),
    );
    return {
      ...base,
      verdict: assessed.risky ? 'risk' : assessed.official ? 'official' : 'unverified',
      evidence: assessed.evidence,
    };
  } catch {
    return {
      ...base,
      verdict: 'incomplete',
      evidence: [
        {
          code: 'source_unavailable',
          label: '未完成来源核验',
          severity: 'warning',
          detail: '公开来源当前不可安全读取或读取失败；不能据此判断可信。',
          sourceUrl: document.url,
        },
      ],
      limitations: [...base.limitations, '来源读取失败，本次未对域名或正文风险进行判断。'],
    };
  }
}
