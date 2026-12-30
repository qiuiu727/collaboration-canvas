import { startServer } from '../../src/server.mjs';
import { createStore } from '../../src/store.mjs';
import { createScriptedAdapters } from './scripted-workflow.mjs';
import { join } from 'node:path';

const [port, dataDirectory, desktopToken] = process.argv.slice(2);
const service = await startServer({
  port: Number(port), dataDirectory, desktopToken,
  pickDirectory: () => join(dataDirectory,'验收项目文件夹'),
  createIntegration({ dataDirectory: directory }) {
    const store = createStore(directory);
    function list(projectId) {
      const connections = new Map();
      for (const node of store.get(projectId)?.nodes || []) {
        const nodeId = node.sessionId || node.id;
        if (node.type !== 'session' || connections.has(nodeId)) continue;
        connections.set(nodeId,{
          nodeId,
          provider:node.provider,
          conversationId:nodeId,
          title:node.title,
          pluginSeen:true,
          sidecarSeen:true,
          guardRequired:true,
        });
      }
      return [...connections.values()];
    }
    return {
      list,
      renameSession(projectId,nodeId,title) {
        const project = store.get(projectId);
        const nodes = project.nodes.map(node => node.type === 'session' && (node.sessionId || node.id) === nodeId ? {...node,title} : node);
        store.save({id:projectId,nodes});
        return {nodeId,title};
      },
      transports: createScriptedAdapters({ delayMs:1080 }),
      pairingState: () => ({ pairing:null, pairingRequests:[] }),
      pendingPromptImports: () => [],
      invitations: () => [],
      pendingStart: () => null,
      requireParticipants() {},
      reconcileProject() {},
      close() {},
    };
  },
});
console.log(service.origin);
process.once('disconnect', () => { void service.close(); });
