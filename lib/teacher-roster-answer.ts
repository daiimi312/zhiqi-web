import {
  AccountError,
  disambiguate,
  numberSchema,
  requireAccountActive,
} from './account-identity.ts';
import { teamMembers, teacherRoster } from './account-teams.ts';
import { competitionManagerParams, managesCompetition } from './advised-competitions.ts';
import { removedStudent } from './account-schema.ts';
import { query } from './store.ts';

type RosterQuestion =
  | { kind: 'invalid' }
  | { kind: 'student'; subject: string; className?: string; leader: boolean }
  | { kind: 'class'; className: string }
  | { kind: 'members'; subject: string; requireMatch?: boolean }
  | { kind: 'leader'; subject: string }
  | { kind: 'competition'; subject: string; detail: 'list' | 'count' | 'size' }
  | { kind: 'vacant' };

// Normalize lookup keys without rewriting words inside actual names.
const key = (value: string) => value.normalize('NFKC').replace(/\s/gu, '');
const unquote = (value: string) => value.replace(/[「」『』《》“”‘’"']/gu, '');
const identifier = /^[\p{L}\p{N}@_.·・‧\-():]{1,160}$/u;

export function parseRosterQuestion(question: string): RosterQuestion | null {
  const text = unquote(key(question))
    .replace(/[?!。]+$/u, '')
    .replace(/^(?:请问|帮我查一下|帮我查|查一下|我想知道)[,:]?/u, '')
    .replace(/(?:吗|呢|呀|啊)$/u, '');
  if (/^(?:如何|怎么|怎样|为什么|假如|假设|如果|写|设计|介绍|解释|推荐|生成)/u.test(text))
    return null;

  if (
    /^(?:列出|查看|查找)?(?:我管理的|我指导的|当前|所有|全部)?(?:缺(?:少)?队长|还没(?:有|选(?:出|好)?)?队长|没(?:有|选(?:出|好)?)队长|未(?:选|设|指定)队长|暂无队长)的队(?:伍)?$/u.test(
      text,
    ) ||
    /^(?:还有|有)?哪(?:些|几支)队(?:伍)?(?:还没(?:有|选(?:出|好)?)?|没有|缺|暂无)队长$/u.test(text)
  )
    return { kind: 'vacant' };

  const competition =
    /^(.+?)(?:的)?(有哪些队(?:伍)?|有哪几支队(?:伍)?|有几(?:支队(?:伍)?|队)|有多少(?:支)?队(?:伍)?|(?:里|中)?每(?:支)?队(?:伍)?(?:各)?(?:有)?(?:多少|几)(?:个)?人)$/u.exec(
      text,
    );
  if (
    competition &&
    identifier.test(competition[1]) &&
    !/^(?:我|我管理|我指导|当前|总共|一共|现在|现有|我们)$/u.test(competition[1])
  )
    return {
      kind: 'competition',
      subject: competition[1],
      detail: /每/u.test(competition[2]) ? 'size' : /哪/u.test(competition[2]) ? 'list' : 'count',
    };

  const team =
    /^(.+?)(?:的)?(成员(?:都是谁|有谁|是谁|有哪些人|名单)?|队员(?:都是谁|有谁|是谁|名单)?|有哪些人|都有谁|有谁|名单|队长是谁|谁是队长|有没有队长|是否有队长|有队长|队长|是谁|谁)$/u.exec(
      text,
    );
  if (
    team &&
    (/队(?:伍)?$/u.test(team[1]) || /^队伍:?./u.test(team[1])) &&
    !/(?:哪(?:个|支|一支)?|那个)队(?:伍)?$/u.test(team[1]) &&
    identifier.test(team[1])
  )
    return { kind: /队长/u.test(team[2]) ? 'leader' : 'members', subject: team[1] };
  if (
    team &&
    identifier.test(team[1]) &&
    /^(?:队长是谁|谁是队长|有没有队长|是否有队长|有队长|队员名单)$/u.test(team[2])
  )
    return { kind: /队长/u.test(team[2]) ? 'leader' : 'members', subject: team[1] };

  const classMatch =
    /^(?:班级[:=]?(.+?)|(.+?班))(?:的)?(?:学生名单|(?:学生|同学)(?:以及|和|及)(?:对应|各自)?(?:所在队(?:伍)?|队伍)|(?:有哪些|都有(?:哪些)?)?(?:学生|同学)(?:(?:各自)?(?:在哪|在那)(?:个)?队(?:伍)?)?|有哪些人|名单)$/u.exec(
      text,
    );
  if (classMatch) {
    const className = classMatch[1] ?? classMatch[2];
    if (identifier.test(className)) return { kind: 'class', className };
  }

  const student =
    /^(.+?)(?:是(?:不是|否是)?队长|(?:在|属于|参加了?|报名了?|是)(?:哪(?:个|一支)?|那个|哪支)(?:队(?:伍)?(?:的(?:队长)?)?|比赛|赛项)|是谁)$/u.exec(
      text,
    );
  if (student) {
    const subject = student[1].replace(/^(学号|用户名)[:=]/u, '$1');
    if (
      /是谁$/u.test(text) &&
      !/^(?:学号|用户名|@|[a-z._-]*\d)/iu.test(subject) &&
      !/(?:同学|学生)是谁$/u.test(text)
    )
      return null;
    const byClass =
      /^(?:班级[:=])?(.+?班)(?:[,:/·的])?(.+)$/u.exec(subject) ??
      /^(?:班级[:=]?)(.+?)[,/:](.+)$/u.exec(subject);
    const leader = /队长$/u.test(text);
    if (byClass && identifier.test(byClass[1]) && identifier.test(byClass[2]))
      return { kind: 'student', className: byClass[1], subject: byClass[2], leader };
    if (
      identifier.test(subject) &&
      !/^(?:我|我们|你|他|她|这|那|谁|队长|组员|成员|队员|什么|什么是)$/u.test(subject)
    )
      return { kind: 'student', subject, leader };
    if (/[<>]/u.test(subject) || subject.length > 160 || /^(?:学号|用户名|@)/u.test(subject))
      return { kind: 'invalid' };
  }

  if (team && identifier.test(team[1]) && !/队长/u.test(team[2]))
    return { kind: 'members', subject: team[1], requireMatch: true };
  return null;
}

type Competition = { id: string; name: string };
type Team = { id: string; name: string; competitions: Competition[] };
type Person = Omit<
  Awaited<ReturnType<typeof teamMembers>>[number],
  'role' | 'joinedAt' | 'id' | 'memberId' | 'displayName'
>;

const source = '来源：当前授权记录';
const noTeam = '当前授权队伍中未找到匹配的活跃队伍。';
const scope = '当前授权队伍及可查询名册范围内未找到匹配学生。';
const matches = (input: string, name: string) => input === key(unquote(name));
const teamLabel = (team: Team) =>
  `《${team.name}》（${team.competitions.map(({ name }) => `《${name}》`).join('、') || '无可见比赛'}）`;

function names(people: Person[]) {
  const normalized = people.map((person) => ({ ...person, realName: key(person.realName) }));
  const labels = disambiguate(normalized);
  return new Map(
    labels.map((person, index) => {
      const prefix =
        person.className && person.displayName.startsWith(person.className + ' · ')
          ? person.className.length + 3
          : 0;
      let label =
        person.displayName.slice(0, prefix) +
        person.displayName.slice(prefix).replace(person.realName, () => people[index].realName);
      if (
        person.username &&
        labels.some(
          (other) => other.userId !== person.userId && other.displayName === person.displayName,
        )
      )
        label += ` · @${person.username}`;
      return [person.userId, label];
    }),
  );
}

async function readRoster(userId: string, studentNumber?: string) {
  try {
    return await teacherRoster(userId, new URLSearchParams(studentNumber ? { studentNumber } : {}));
  } catch (error) {
    if (error instanceof AccountError && error.status === 403) return null;
    throw error;
  }
}

export async function answerRoster(userId: string, intent: RosterQuestion, teams: Team[]) {
  await requireAccountActive(userId);
  const answer = (lines: string[]) => [source, ...lines].join('\n');
  if (intent.kind === 'invalid')
    return answer(['未能识别查询标识。可输入姓名、完整学号或 @用户名。']);
  const findTeams = (subject: string) => {
    const exact = teams.filter((team) => matches(subject, team.name));
    if (exact.length) return exact;
    const name = subject.replace(/^队伍:?/u, '');
    return teams.filter(
      (team) =>
        matches(name, team.name) ||
        team.competitions.some(({ name: competition }) =>
          [
            `${competition}的${team.name}`,
            `${competition}${team.name}`,
            `${competition}:${team.name}`,
          ].some((label) => matches(name, label)),
        ),
    );
  };
  if (intent.kind === 'competition') {
    const managed = await query(
      `SELECT c.id,c.name FROM competitions c WHERE ${managesCompetition('c')} ORDER BY c.name,c.id`,
      competitionManagerParams(userId),
    );
    const competitions = new Map(
      [
        ...managed.map((row) => ({ id: String(row.id), name: String(row.name) })),
        ...teams.flatMap((team) => team.competitions),
      ].map((competition) => [competition.id, competition]),
    );
    const all = [...competitions.values()];
    const exact = all.filter(({ name }) => matches(intent.subject, name));
    const found = exact.length
      ? exact
      : all.filter(({ name }) => matches(intent.subject, `${name}比赛`));
    if (!found.length) return answer(['当前授权范围内未找到匹配的比赛。']);
    const lines = found.length > 1 ? ['授权范围内有同名比赛，以下按比赛分别列出。'] : [];
    for (const [index, competition] of found.entries()) {
      const linked = teams.filter((team) =>
        team.competitions.some(({ id }) => id === competition.id),
      );
      const label = found.length > 1 ? `（同名记录 ${index + 1}）` : '';
      lines.push(`《${competition.name}》${label}在当前授权范围内有 ${linked.length} 支活跃队伍。`);
      if (intent.detail !== 'count')
        for (const team of linked) {
          let size = '';
          if (intent.detail === 'size') {
            const [count] = await query('SELECT COUNT(*) AS n FROM team_members WHERE team_id=?', [
              team.id,
            ]);
            size = `：${Number(count.n)} 人`;
          }
          lines.push(`• 《${team.name}》${size}`);
        }
    }
    return answer(lines);
  }

  if (intent.kind === 'members' || intent.kind === 'leader' || intent.kind === 'vacant') {
    const selected = intent.kind === 'vacant' ? teams : findTeams(intent.subject);
    if (!selected.length && intent.kind === 'members' && intent.requireMatch) return null;
    if (!selected.length && intent.kind !== 'vacant') return answer([noTeam]);
    const lines: string[] = [];
    if (intent.kind !== 'vacant' && selected.length > 1)
      lines.push('当前授权范围内有同名队伍，以下按关联比赛分别列出。');
    for (const team of selected) {
      const members = await teamMembers(team.id);
      const leader = members.find((person) => person.role === 'leader');
      if (intent.kind === 'vacant' && leader) continue;
      lines.push(`${teamLabel(team)}：${leader ? `队长 ${leader.displayName}` : '暂无队长'}`);
      if (intent.kind === 'members')
        lines.push(
          ...(members.length
            ? members.map(
                (person) =>
                  `• ${person.displayName}（${person.role === 'leader' ? '队长' : '队员'}）`,
              )
            : ['暂无队员。']),
        );
    }
    return answer(lines.length ? lines : ['当前授权范围内没有缺队长的活跃队伍。']);
  }

  const subject = intent.kind === 'student' ? intent.subject : '';
  const explicitNumber = subject.startsWith('学号');
  const username = /^(?:用户名@?|@)(.+)$/u.exec(subject)?.[1];
  const number =
    explicitNumber || (!username && /^[\da-z._-]*\d[\da-z._-]*$/iu.test(subject))
      ? numberSchema.safeParse(subject.replace(/^学号/u, ''))
      : null;
  const needsClass = Boolean(intent.className);
  const roster = await readRoster(userId, number?.success ? number.data : undefined);
  if (needsClass && !roster) return answer(['当前账号无权查询班级名册。']);
  const classes = roster?.classes.filter(
    ({ name }) => intent.className && matches(intent.className, name),
  );
  if (needsClass && !classes?.length) return answer(['当前授权名册中未找到匹配班级。']);
  const numberOnly = explicitNumber || /^\d+$/u.test(subject);
  const samePerson = (person: Person, name = subject) => {
    if (person.userId === removedStudent) return false;
    if (needsClass && !classes?.some(({ id }) => id === person.classId)) return false;
    if (intent.kind === 'class') return true;
    if (username) return person.username.toLowerCase() === username.toLowerCase();
    return (
      !numberOnly &&
      (matches(name, person.realName) ||
        (/^[a-z0-9_]+$/iu.test(name) && person.username.toLowerCase() === name.toLowerCase()))
    );
  };
  const authorizedRoster = (roster?.students ?? []).filter(
    (person) =>
      samePerson(person) ||
      (number?.success && (!needsClass || classes?.some(({ id }) => id === person.classId))),
  );
  const people = new Map<string, Person>(authorizedRoster.map((person) => [person.userId, person]));
  const shorterName = subject.replace(/(?:同学|学生)(?:现在)?$/u, '');
  const withTitle = new Map<string, Person>();
  const remember = (person: Person) => {
    if (samePerson(person)) people.set(person.userId, people.get(person.userId) ?? person);
    else if (shorterName && shorterName !== subject && samePerson(person, shorterName))
      withTitle.set(person.userId, withTitle.get(person.userId) ?? person);
  };
  for (const person of roster?.students ?? []) remember(person);
  const memberships = new Map<string, { team: Team; role: string; leader: string | undefined }[]>();
  for (const team of teams) {
    const members = await teamMembers(team.id);
    const leader = members.find((person) => person.role === 'leader');
    for (const person of members) {
      if (!needsClass) remember(person);
      const links = memberships.get(person.userId) ?? [];
      links.push({ team, role: person.role, leader: leader?.displayName });
      memberships.set(person.userId, links);
    }
  }
  if (!people.size) for (const [id, person] of withTitle) people.set(id, person);
  if (!people.size)
    return answer([intent.kind === 'class' ? '当前授权班级名册中暂无可查询学生。' : scope]);
  const labels = names([...people.values()]);
  const lines: string[] = [];
  if (intent.kind === 'student' && people.size > 1)
    lines.push('找到多名匹配学生，以下分别列出。可用班级加姓名、完整学号或 @用户名确认。');
  for (const [id, label] of labels) {
    const links = memberships.get(id);
    lines.push(
      `${label}：${links?.length ? '' : '在可查询名册中，当前授权队伍内无活跃队伍记录。'}`,
    );
    for (const { team, role, leader } of links ?? [])
      lines.push(
        `• ${teamLabel(team)}：${role === 'leader' ? '队长' : '队员'}${role === 'leader' ? '' : leader ? `，队长 ${leader}` : '，暂无队长'}`,
      );
    if (
      intent.kind === 'student' &&
      intent.leader &&
      links?.length &&
      !links.some(({ role }) => role === 'leader')
    )
      lines.push('在当前授权队伍中未担任队长。');
  }
  return answer(lines);
}
