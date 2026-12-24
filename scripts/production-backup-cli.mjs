export function readOnlyQuery(project,{sql,file}) {
  const options=['db','query','--remote='+project,'--read-only','--output-format','json'];
  if (file) {
    return {args:[...options,'--file',file],display:['supabase',...options,'--file',file].join(' ')};
  }
  return {args:[...options,'--',sql],display:['supabase',...options,'--','[SQL omitido]'].join(' ')};
}

export function storageDownload(project,{bucket_id,name},destination) {
  const options=['storage','cp','--experimental','--remote='+project,'--output-format','json'];
  return {
    args:[...options,'ss:///'+bucket_id+'/'+name,destination],
    display:['supabase',...options,'[objeto privado]','[destino local]'].join(' '),
  };
}

function structuredError(...outputs) {
  for (const output of outputs) {
    for (const line of String(output ?? '').split('\n')) {
      if (!line.trimStart().startsWith('{')) continue;
      try {
        const entry=JSON.parse(line);
        if (entry._tag==='Error' && entry.error) return entry.error;
      } catch {
        // The CLI may mix human-readable status lines with JSON.
      }
    }
  }
}

export function commandFailure(label,display,error) {
  const entry=structuredError(error.stdout,error.stderr);
  const message=typeof entry?.message==='string' ? entry.message : String(error.stderr ?? '');
  const status=Number.isInteger(error.status) ? 'saída '+error.status :
    error.signal ? 'sinal '+error.signal : 'sem código de saída';
  const code=/^(?:UnrecognizedOption|[A-Z][A-Za-z]+Error)$/.test(entry?.code) ? ' · '+entry.code : '';
  const structuredStatus=String(entry?.status ?? entry?.statusCode ?? '');
  const http=/^[45][0-9]{2}$/.test(structuredStatus) ? structuredStatus :
    message.match(/\b(?:HTTP(?: status)?|status(?: code)?|statusCode)["'\s:=]+([45][0-9]{2})\b/i)?.[1];
  const sqlstate=message.match(/\b(?:SQLSTATE[\s:=]+|ERROR:\s*)([0-9A-Z]{5})\b/i)?.[1];
  // CLI help can mention access tokens and error messages can contain SQL or secrets.
  // Report only known diagnostic text and codes.
  let reason='detalhes da CLI omitidos para proteger dados';
  if (entry?.code==='ExperimentalRequiredError') {
    reason='must set the --experimental flag to run this command';
  } else if (entry?.code==='UnrecognizedOption') {
    reason='Unrecognized flag: [argumento omitido]' +
      (display.startsWith('supabase db query ') ? ' in command supabase db query' : '');
  } else if (/AuthRequiredError$/.test(entry?.code) || /^Access token not provided\./im.test(message)) {
    reason='Access token not provided.';
  } else if (http==='401' || entry?.code==='StorageAuthTokenError' || /\b(?:unauthorized|invalid access token)\b/i.test(message)) {
    reason='Autenticação recusada pela API.';
  } else if (entry?.code==='StorageMissingApiKeyError') {
    reason='A CLI não obteve uma chave de acesso ao Storage.';
  } else if (http==='403' || sqlstate==='42501' ||
    /\b(?:forbidden|insufficient privileges|permission denied|operation not permitted)\b/i.test(message)) {
    reason='Permissão negada.';
  } else if (http==='404' || entry?.code==='StorageObjectNotFoundError' ||
    /\b(?:NoSuchKey|NoSuchBucket|object not found|bucket not found)\b/i.test(message)) {
    reason='Objeto ou bucket não encontrado.';
  } else if (http==='429') {
    reason='Limite de requisições do Storage atingido.';
  } else if (['StorageGatewayNetworkError','StorageApiKeysNetworkError'].includes(entry?.code) ||
    /\b(?:transport error|ECONNREFUSED|ENOTFOUND)\b/i.test(message)) {
    reason='Falha de rede na conexão ao Storage.';
  } else if (entry?.code==='StorageFileError') {
    reason='A CLI não conseguiu gravar o arquivo local.';
  } else if (/\b(?:Docker|socket|daemon)\b/i.test(message)) {
    reason='Docker ou socket inacessível.';
  } else if (error.code==='ENOENT') {
    reason='Executável ausente.';
  } else if (error.code==='ETIMEDOUT') {
    reason='Tempo limite excedido.';
  }
  const serverCodes=[http && 'HTTP '+http,sqlstate && 'SQLSTATE '+sqlstate].filter(Boolean);
  return new Error(label+' — '+display+' ('+status+code+
    (serverCodes.length ? ' · '+serverCodes.join(' · ') : '')+') — '+reason);
}
