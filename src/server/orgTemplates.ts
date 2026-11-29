import { copyEventConfig } from '../shared/copyEvent';
import { newId } from '../shared/factory';
import { eventConfigSchema, type EventConfig } from '../shared/schema';
import type { Db } from './db';
import { HttpError, type Repo } from './repo';

/**
 * An organization's saved event setups (product.md "Reusable organizer templates"). A template is a frozen snapshot of
 * an event's published version, so it is always a setup that passed publish review. Saving the same name again adds
 * the next version; nothing edits a template in place, so events already made from it never change. Starting an
 * event from a template copies it like a previous edition: fresh ids, cleared windows and a review checklist.
 */
export interface OrgTemplate {
  id: string;
  name: string;
  version: number;
  sourceEventId: string;
  sourceVersion: number;
  season: number;
  ruleSource: string;
  createdAt: string;
}

type Row = { id: string; name: string; version: number; source_event_id: string; source_version: number; season: number; rule_source: string; created_at: string };
const toTemplate = (r: Row): OrgTemplate => ({
  id: r.id, name: r.name, version: r.version, sourceEventId: r.source_event_id, sourceVersion: r.source_version, season: r.season, ruleSource: r.rule_source, createdAt: r.created_at,
});
const COLUMNS = 'id, name, version, source_event_id, source_version, season, rule_source, created_at';

export function createOrgTemplates(db: Db, repo: Repo, clock: () => Date) {
  return {
    async list(organizationId: string): Promise<OrgTemplate[]> {
      return (await db.all<Row>(`SELECT ${COLUMNS} FROM organization_templates WHERE organization_id = $1 ORDER BY lower(name), version DESC`, [organizationId])).map(toTemplate);
    },

    /** Saves the event's published version under a name, as version 1 or the next version of that name. */
    async save(organizationId: string, eventId: string, name: string, accountId: string): Promise<OrgTemplate> {
      const { config, version: sourceVersion } = await repo.getPublished(eventId, 'Publish the event first, so the template is a reviewed setup.');
      return db.transaction(async () => {
        await db.lock(`org-templates:${organizationId}`);
        const latest = await db.get<{ v: number | null }>(`SELECT max(version) AS v FROM organization_templates WHERE organization_id = $1 AND lower(name) = lower($2)`, [organizationId, name]);
        const row = await db.get<Row>(
          `INSERT INTO organization_templates (id, organization_id, name, version, source_event_id, source_version, season, rule_source, config_json, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${COLUMNS}`,
          [newId('tpl'), organizationId, name, (latest?.v ?? 0) + 1, eventId, sourceVersion, config.ruleSet.season, config.ruleSet.source, JSON.stringify(config), accountId, clock().toISOString()],
        );
        return toTemplate(row!);
      });
    },

    /** A new unpublished draft in the organization from a template, with the template recorded as its source. */
    async createEvent(organizationId: string, templateId: string, name: string) {
      const row = await db.get<Row & { config_json: unknown }>(`SELECT ${COLUMNS}, config_json FROM organization_templates WHERE id = $1 AND organization_id = $2`, [templateId, organizationId]);
      if (!row) throw new HttpError(404, 'Template not found.');
      const source: EventConfig = eventConfigSchema.parse(row.config_json);
      const config = copyEventConfig(
        source,
        { eventId: row.source_event_id, version: row.source_version, eventName: source.event.name, template: { id: row.id, name: row.name, version: row.version } },
        name,
        clock().toISOString(),
      );
      return repo.createEvent(organizationId, config);
    },
  };
}
