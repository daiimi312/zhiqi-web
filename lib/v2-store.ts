import { randomUUID } from 'node:crypto';
import { currentOwnerId, query, transaction } from './store.ts';
import { seal, unseal } from './crypto.ts';
import type { MaterialItem, VerificationReport } from './v2-types.ts';

const decode = <T>(value: unknown): T => JSON.parse(unseal(String(value)).toString());

/** Small v2 records remain independently encrypted and are always scoped to the session owner. */
export async function listVerificationReports(workspaceId: string) {
  const rows = await query(
    'SELECT body FROM verification_reports WHERE owner_id=? AND workspace_id=? ORDER BY created_at DESC',
    [ownerId(), workspaceId],
  );
  return rows.map((row) => decode<VerificationReport>(row.body));
}

export async function saveVerificationReport(workspaceId: string, report: VerificationReport) {
  await query(
    'INSERT INTO verification_reports (id,owner_id,workspace_id,document_id,body,created_at) VALUES (?,?,?,?,?,?)',
    [
      report.id,
      ownerId(),
      workspaceId,
      report.documentId,
      seal(JSON.stringify(report)),
      Date.parse(report.checkedAt),
    ],
  );
  return report;
}

export async function listMaterials(workspaceId: string): Promise<MaterialItem[]> {
  const rows = await query(
    'SELECT body FROM materials WHERE owner_id=? AND workspace_id=? ORDER BY updated_at DESC',
    [ownerId(), workspaceId],
  );
  return rows.map((row) => decode<MaterialItem>(row.body));
}

/** Remove checklist rows whose source field was deleted; return encrypted attachment basenames for cleanup. */
export async function deleteStaleMaterials(workspaceId: string, validFieldIds: string[]) {
  const valid = new Set(validFieldIds);
  const rows = await query(
    'SELECT id,field_id,body FROM materials WHERE owner_id=? AND workspace_id=?',
    [ownerId(), workspaceId],
  );
  const stale = rows.filter((row) => !valid.has(String(row.field_id)));
  const storageNames: string[] = [];
  if (!stale.length) return storageNames;
  await transaction(async () => {
    for (const row of stale) {
      const item = decode<MaterialItem>(row.body);
      storageNames.push(...item.files.map((file) => file.storageName));
      await query('DELETE FROM materials WHERE owner_id=? AND workspace_id=? AND id=?', [
        ownerId(),
        workspaceId,
        String(row.id),
      ]);
    }
  });
  return storageNames;
}

/** Scheduler-only scope enumeration returns identifiers, never business content. */
export async function listMaterialScopes() {
  const rows = await query('SELECT DISTINCT owner_id,workspace_id FROM materials');
  return rows.map((row) => ({
    ownerId: String(row.owner_id),
    workspaceId: String(row.workspace_id),
  }));
}

export async function getMaterial(
  workspaceId: string,
  materialId: string,
): Promise<MaterialItem | null> {
  const [row] = await query(
    'SELECT body FROM materials WHERE owner_id=? AND workspace_id=? AND id=?',
    [ownerId(), workspaceId, materialId],
  );
  return row ? decode<MaterialItem>(row.body) : null;
}

export async function saveMaterial(workspaceId: string, material: MaterialItem) {
  return transaction(async () => {
    const [existing] = await query(
      'SELECT id FROM materials WHERE owner_id=? AND workspace_id=? AND field_id=?',
      [ownerId(), workspaceId, material.fieldId],
    );
    if (existing) {
      material.id = String(existing.id);
      await query(
        'UPDATE materials SET body=?,updated_at=? WHERE owner_id=? AND workspace_id=? AND id=?',
        [
          seal(JSON.stringify(material)),
          Date.parse(material.updatedAt),
          ownerId(),
          workspaceId,
          material.id,
        ],
      );
    } else {
      if (!material.id) material.id = randomUUID();
      await query(
        'INSERT INTO materials (id,owner_id,workspace_id,field_id,body,updated_at) VALUES (?,?,?,?,?,?)',
        [
          material.id,
          ownerId(),
          workspaceId,
          material.fieldId,
          seal(JSON.stringify(material)),
          Date.parse(material.updatedAt),
        ],
      );
    }
    return material;
  });
}

export async function deleteV2Workspace(workspaceId: string) {
  return transaction(async () => {
    const rows = await query('SELECT body FROM materials WHERE owner_id=? AND workspace_id=?', [
      ownerId(),
      workspaceId,
    ]);
    const materials = rows.map((row) => decode<MaterialItem>(row.body));
    await query('DELETE FROM materials WHERE owner_id=? AND workspace_id=?', [
      ownerId(),
      workspaceId,
    ]);
    await query('DELETE FROM verification_reports WHERE owner_id=? AND workspace_id=?', [
      ownerId(),
      workspaceId,
    ]);
    return materials.flatMap((item) => item.files.map((file) => file.storageName));
  });
}

// All queries derive ownership from the authenticated async request scope.
function ownerId() {
  return currentOwnerId();
}
