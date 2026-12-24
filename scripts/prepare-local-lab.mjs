import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(await realpath(tmpdir()),'eed-local-lab-'));
const tag = randomBytes(4).toString('hex');
const stacks = {};
for (const [name,base] of [['source',55430],['target',56430]]) {
  const id = 'eed-'+name+'-'+tag;
  const workdir = join(root,name);
  const supabase = join(workdir,'supabase');
  await mkdir(supabase,{recursive:true});
  await cp(new URL('../supabase/migrations/',import.meta.url),join(supabase,'migrations'),{recursive:true});
  await writeFile(join(supabase,'config.toml'),`project_id = "${id}"
[api]
enabled = true
port = ${base+1}
schemas = ["public", "graphql_public"]
extra_search_path = ["public", "extensions"]

[db]
port = ${base+2}
shadow_port = ${base+7}
major_version = 17

[db.seed]
enabled = false

[db.pooler]
enabled = false

[studio]
enabled = false

[analytics]
enabled = false

[realtime]
enabled = false

[edge_runtime]
enabled = false

[storage]
enabled = true

[auth]
enabled = true
site_url = "http://127.0.0.1:5187/app/"
additional_redirect_urls = ["http://127.0.0.1:5187/app/**"]
enable_signup = true

[auth.rate_limit]
email_sent = 30

[auth.email]
enabled = true
enable_confirmations = true
max_frequency = "1s"

[local_smtp]
enabled = ${name==='source'}
port = ${base+4}
`,{flag:'wx',mode:0o600});
  stacks[name] = {id,workdir,api:'http://127.0.0.1:'+(base+1),db:base+2,mail:'http://127.0.0.1:'+(base+4)};
}
await writeFile(join(root,'lab.json'),JSON.stringify(stacks,null,2)+'\n',{flag:'wx',mode:0o600});
console.log(root);
