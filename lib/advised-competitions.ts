import { randomUUID } from 'node:crypto';
import { StoredDataError } from './api-errors.ts';
import { contactHash } from './crypto.ts';
import { decodeWorkspace, query } from './store.ts';
import { accountChange } from './account-identity.ts';
import { canLinkAdvisedTeam } from './account-teams.ts';

const lock = () => (process.env.DATABASE_URL ? ' FOR UPDATE' : '');
const normalizedTitle = (title: string) => title.trim().replace(/\s+/gu, ' ');

// An advisor change detaches the affected team's automatic entries in the same
// transaction. Every active team in an automatic competition shares its advisor set.
export const managesCompetition = (alias: string) => `(
  NOT EXISTS (SELECT 1 FROM competition_account_rules cr WHERE cr.competition_id=${alias}.id AND cr.archived_at IS NOT NULL) AND (
  (( ${alias}.owner_id=? OR EXISTS (SELECT 1 FROM competition_collaborators cc
    WHERE cc.competition_id=${alias}.id AND cc.user_id=?))
    AND NOT EXISTS (SELECT 1 FROM advised_competitions ac WHERE ac.competition_id=${alias}.id))
  OR EXISTS (SELECT 1 FROM advised_competitions ac INNER JOIN competition_teams ct
    ON ct.competition_id=ac.competition_id AND ct.status='active'
    INNER JOIN teams live_team ON live_team.id=ct.team_id AND live_team.dissolved_at IS NULL
    INNER JOIN team_teachers tt ON tt.team_id=live_team.id
    WHERE ac.competition_id=${alias}.id AND ac.dismissed=0 AND tt.teacher_user_id=?)
))`;

export const competitionManagerParams = (id: string) => [id, id, id];

export async function detachAdvisedCompetitions(teamId: string) {
  await query(
    `UPDATE competition_teams SET status='left' WHERE team_id=? AND status='active'
     AND competition_id IN (SELECT competition_id FROM advised_competitions)`,
    [teamId],
  );
}

async function sharedTitles(teamId: string) {
  const workspaces = await query(
    `SELECT w.body FROM team_workspaces tw INNER JOIN user_workspaces w ON w.id=tw.workspace_id
     WHERE tw.team_id=?
       AND NOT EXISTS (SELECT 1 FROM team_notice_claims cl WHERE cl.workspace_id=w.id)
       AND NOT EXISTS (SELECT 1 FROM notice_claims cl WHERE cl.workspace_id=w.id)
       AND NOT EXISTS (SELECT 1 FROM dissolved_team_personal_workspaces p WHERE p.workspace_id=w.id)`,
    [teamId],
  );
  const titles = new Set<string>();
  for (const row of workspaces) {
    try {
      const title = normalizedTitle(decodeWorkspace(row.body).title);
      if (title) titles.add(title);
    } catch (error) {
      if (!(error instanceof StoredDataError)) throw error;
    }
  }
  return [...titles].sort();
}

async function reusableFormalTitles(teamId: string, advisorIds: string[]) {
  // Reuse only a formal competition that already contains this team and is managed
  // by every advisor. This never adds a team or a manager to a formal competition.
  const rows = await query(
    `SELECT c.id,c.name,c.owner_id,cc.user_id FROM competitions c
     INNER JOIN competition_teams ct ON ct.competition_id=c.id AND ct.status='active'
     LEFT JOIN competition_collaborators cc ON cc.competition_id=c.id
     WHERE ct.team_id=? AND NOT EXISTS (SELECT 1 FROM advised_competitions ac WHERE ac.competition_id=c.id)`,
    [teamId],
  );
  const competitions = new Map<string, { name: string; managers: Set<string> }>();
  for (const row of rows) {
    const id = String(row.id);
    const competition = competitions.get(id) ?? {
      name: normalizedTitle(String(row.name)),
      managers: new Set([String(row.owner_id)]),
    };
    if (row.user_id) competition.managers.add(String(row.user_id));
    competitions.set(id, competition);
  }
  return new Set(
    [...competitions.values()]
      .filter(({ managers }) => advisorIds.every((id) => managers.has(id)))
      .map(({ name }) => name),
  );
}

async function bindAdvisedCompetition(title: string, advisorIds: string[], teamId: string) {
  const scopeHash = contactHash(`advised-competition:${JSON.stringify([advisorIds, title])}`);
  const newId = randomUUID();
  // MySQL's duplicate-key update takes the binding's write lock without upgrading
  // a shared lock when concurrent teams already use the same binding.
  const bind = process.env.DATABASE_URL
    ? 'ON DUPLICATE KEY UPDATE scope_hash=scope_hash'
    : 'ON CONFLICT(scope_hash) DO NOTHING';
  await query(
    `INSERT INTO advised_competitions (scope_hash,competition_id,owner_id) VALUES (?,?,?) ${bind}`,
    [scopeHash, newId, advisorIds[0]],
  );
  const [binding] = await query(
    'SELECT competition_id,dismissed FROM advised_competitions WHERE scope_hash=?' + lock(),
    [scopeHash],
  );
  if (Number(binding.dismissed)) return null;
  const id = String(binding.competition_id);
  const [link] = await query(
    'SELECT status FROM competition_teams WHERE competition_id=? AND team_id=?',
    [id, teamId],
  );
  // Existing active links can contain pre-upgrade overlaps. Keep them visible.
  if (link?.status === 'active') return id;
  const timestamp = Date.now();
  if (id === newId) {
    const characters = [...title];
    const displayTitle = characters.length > 120 ? `${characters.slice(0, 119).join('')}…` : title;
    // Only the derived permission path can grant management for a synchronized competition.
    // Use the competition ID in the legacy owner column so old releases fail closed.
    await query(
      'INSERT INTO competitions (id,owner_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      [id, id, displayTitle, '', timestamp, timestamp],
    );
  }
  if ((link && link.status !== 'left') || !(await canLinkAdvisedTeam(id, teamId))) return null;
  if (link)
    await query(
      "UPDATE competition_teams SET status='active',joined_at=? WHERE competition_id=? AND team_id=?",
      [timestamp, id, teamId],
    );
  else
    await query(
      "INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,'active',?)",
      [randomUUID(), id, teamId, timestamp],
    );
  return id;
}

export async function syncAdvisedCompetitions(userId: string) {
  const teams = await query(
    `SELECT t.id FROM team_teachers tt INNER JOIN teams t ON t.id=tt.team_id AND t.dissolved_at IS NULL
     WHERE tt.teacher_user_id=? ORDER BY t.id`,
    [userId],
  );
  for (const team of teams) {
    const teamId = String(team.id);
    await accountChange(async () => {
      const [active] = await query(
        'SELECT id FROM teams WHERE id=? AND dissolved_at IS NULL' + lock(),
        [teamId],
      );
      if (!active) return;
      const advisors = await query(
        'SELECT teacher_user_id FROM team_teachers WHERE team_id=? ORDER BY teacher_user_id',
        [teamId],
      );
      const advisorIds = advisors.map((row) => String(row.teacher_user_id));
      if (!advisorIds.includes(userId)) return;

      const titles = await sharedTitles(teamId);
      const formalTitles = titles.length
        ? await reusableFormalTitles(teamId, advisorIds)
        : new Set<string>();
      const retained = new Set<string>();
      for (const title of titles) {
        if (formalTitles.has(title)) continue;
        const competitionId = await bindAdvisedCompetition(title, advisorIds, teamId);
        if (competitionId) retained.add(competitionId);
      }
      const links = await query(
        `SELECT ct.id,ct.competition_id FROM competition_teams ct
         INNER JOIN advised_competitions ac ON ac.competition_id=ct.competition_id
         WHERE ct.team_id=? AND ct.status='active'`,
        [teamId],
      );
      for (const link of links) {
        if (!retained.has(String(link.competition_id)))
          await query("UPDATE competition_teams SET status='left' WHERE id=?", [String(link.id)]);
      }
    });
  }
}
