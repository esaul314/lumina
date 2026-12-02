// Private test build only: observe the actual receive guard and its React commit.
import { build } from '../client/node_modules/vite/dist/node/index.js';
import config from '../client/vite.config.js';
import path from 'node:path';
import fs from 'node:fs';
const root = path.resolve('client');
const outDir = path.resolve(process.env.LUMINA_ORACLE_OUT || '');
const parent = path.dirname(outDir);
const parentStat = fs.lstatSync(parent);
if (path.dirname(parent) !== '/tmp' || !path.basename(parent).startsWith('lumina-oracle-') ||
    !parentStat.isDirectory() || parentStat.isSymbolicLink() || fs.realpathSync(parent) !== parent ||
    path.basename(outDir) !== 'dist') throw new Error('Use dist within a real /tmp/lumina-oracle-* directory');
try { fs.lstatSync(outDir); throw new Error('Oracle output already exists'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const mode = process.env.LUMINA_ORACLE_MUTANT || '';
if (!["", "stale-guard-disabled", "error-unprocessed", "error-clears-reading"].includes(mode)) throw new Error(`Unknown oracle mutant: ${mode}`);
const replaceOne = (source, before, after) => {
  if (source.split(before).length !== 2) throw new Error(`Instrumentation anchor changed: ${before}`);
  return source.replace(before, after);
};
const instrument = { name:'refresh-oracle', enforce:'pre', transform(source, id) {
  if (!id.endsWith('/components/Dashboard.jsx')) return;
  source = replaceOne(source, '  const environmentReceipts = useRef(', `  const [oracleCommit, setOracleCommit] = useState(null);\n  useLayoutEffect(() => { if (oracleCommit !== null) (window.__refreshOracle ||= {receives:[], commits:[]}).commits.push(oracleCommit); }, [oracleCommit]);\n  const environmentReceipts = useRef(`);
  const guard = '      if (cancelled || !enabled || !owner.enabled || generation !== owner.generation || request < owner.settled) return;';
  const check = mode === 'stale-guard-disabled' ? 'cancelled || !enabled || !owner.enabled || generation !== owner.generation' : 'cancelled || !enabled || !owner.enabled || generation !== owner.generation || request < owner.settled';
  source = replaceOne(source, guard, `      const oracleId = data?.__refreshOracleId;\n      const rejected = ${check};\n      if (oracleId != null) (window.__refreshOracle ||= {receives:[], commits:[]}).receives.push({id: oracleId, rejected});\n      if (rejected) return;\n      if (oracleId != null) setOracleCommit(oracleId);`);
  if (mode === 'error-unprocessed') source = replaceOne(source, '        receive(data, generation, request, enabled);', "        if (!data?.error) receive(data, generation, request, enabled);");
  if (mode === 'error-clears-reading') source = replaceOne(source, '      setEnvironment(current => updateIndoorEnvironment(current, data, now));', '      setEnvironment(current => data?.error ? null : updateIndoorEnvironment(current, data, now));');
  return {code:source, map:null};
}};
await build({...config, root, configFile:false, plugins:[instrument,...config.plugins], build:{outDir, emptyOutDir:false}});
