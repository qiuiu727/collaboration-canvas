import { createHash } from 'node:crypto';
import { operationError } from '../../store.mjs';

export const syncKeyPattern = /^[a-f0-9]{32}$/u;
export const syncIdPattern = /^[a-zA-Z0-9_-]{1,96}$/u;
const providers = new Set(['codex', 'antigravity']);
const runStates = new Set(['running', 'paused', 'completed', 'failed', 'stopped', 'interrupted']);
const invalid = () => operationError('云端项目摘要或版本关系无效，无法同步。', 409);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value, length) => typeof value === 'string' && value.length <= length;
const roundCount = count => Number.isInteger(count) && count >= 0 && count <= 100;

export function snapshotHash(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function normalizeProgress(value) {
  if (value === null) return null;
  if (!object(value) || !runStates.has(value.status) || !roundCount(value.completedRounds)
    || !roundCount(value.maxRounds) || value.maxRounds < 1 || value.completedRounds > value.maxRounds
    || Object.keys(value).some(key => !['status', 'completedRounds', 'maxRounds'].includes(key))) throw invalid();
  return { status: value.status, completedRounds: value.completedRounds, maxRounds: value.maxRounds };
}

function runProgress(run) {
  if (!run || !runStates.has(run.status) || !roundCount(run.maxRounds) || run.maxRounds < 1) return null;
  const replied = new Set((run.tasks || [])
    .filter(task => task.status === 'replied' && Number.isInteger(task.round) && task.round >= 1 && task.round <= run.maxRounds)
    .map(task => task.round));
  return { status: run.status, completedRounds: replied.size, maxRounds: run.maxRounds };
}

export function normalizeSnapshot(value) {
  if (!object(value) || !string(value.goal, 6000) || !Array.isArray(value.roles) || value.roles.length > 120
      || Object.keys(value).some(key => !['goal', 'roles', 'progress'].includes(key))) throw invalid();
  const seen = new Set();
  const roles = value.roles.map(role => {
    if (!object(role) || typeof role.nodeId !== 'string' || !syncIdPattern.test(role.nodeId) || seen.has(role.nodeId)
      || !providers.has(role.provider) || !string(role.text, 6000)
      || Object.keys(role).some(key => !['nodeId', 'provider', 'text'].includes(key))) throw invalid();
    seen.add(role.nodeId);
    return { nodeId: role.nodeId, provider: role.provider, text: role.text };
  });
  roles.sort((a, b) => a.nodeId < b.nodeId ? -1 : Number(a.nodeId > b.nodeId));
  return { goal: value.goal, roles, progress: normalizeProgress(value.progress) };
}

export function captureSnapshot(project, run, accepted) {
  const roles = project.nodes.filter(node => node.type === 'session')
    .map(node => ({ nodeId: node.id, provider: node.provider, text: node.text }));
  const progress = accepted && accepted.localRunId === (run?.id ?? null) ? accepted.progress : runProgress(run);
  return normalizeSnapshot({ goal: project.goal, roles, progress });
}

export function projectChanges(project, snapshot) {
  const roles = new Map(snapshot.roles.map(role => [role.nodeId, role]));
  return {
    goal: snapshot.goal,
    nodes: project.nodes.map(node => {
      const role = node.type === 'session' && roles.get(node.id);
      return role && role.provider === node.provider ? { ...node, text: role.text } : node;
    }),
  };
}

function sameParents(a, b) {
  return a.length === b.length && a.every(parent => b.includes(parent));
}

export function validSyncParents(parents) {
  return Array.isArray(parents) && parents.length <= 16 && new Set(parents).size === parents.length
    && parents.every(id => typeof id === 'string' && syncIdPattern.test(id));
}

export function headVersions(versions) {
  if (!Array.isArray(versions) || versions.length > 2000) throw invalid();
  const all = new Map();
  for (const version of versions) {
    if (!object(version) || typeof version.id !== 'string' || !syncIdPattern.test(version.id)
      || all.has(version.id) || !validSyncParents(version.parents)) throw invalid();
    all.set(version.id, version);
  }
  const heads = new Set(all.keys());
  const states = new Map();
  function visit(id) {
    if (states.get(id) === 'done') return;
    if (!all.has(id) || states.get(id) === 'visiting') throw invalid();
    states.set(id, 'visiting');
    for (const parent of all.get(id).parents) {
      heads.delete(parent);
      visit(parent);
    }
    states.set(id, 'done');
  }
  for (const id of all.keys()) visit(id);
  if (heads.size > 16) throw operationError('云端并发版本过多，当前无法安全合并。', 409);
  return [...heads].sort().map(id => all.get(id));
}

export function readVersion(version, envelope) {
  if (!object(envelope) || !validSyncParents(envelope.parents) || !sameParents(version.parents, envelope.parents)
    || typeof envelope.date !== 'string' || envelope.date.length !== 24
    || !Number.isFinite(Date.parse(envelope.date)) || new Date(envelope.date).toISOString() !== envelope.date) throw invalid();
  return { id: version.id, date: envelope.date, snapshot: normalizeSnapshot(envelope.snapshot) };
}

export function previewVersion(project, version) {
  const sessions = new Map(project.nodes.filter(node => node.type === 'session').map(node => [node.id, node]));
  const { goal, roles, progress } = version.snapshot;
  return {
    id: version.id, date: version.date, goal, progress,
    roles: roles.map(role => ({ ...role, matched: sessions.get(role.nodeId)?.provider === role.provider })),
  };
}
