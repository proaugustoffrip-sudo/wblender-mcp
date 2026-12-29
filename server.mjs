import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const pathKey=process.env.MCP_PATH_KEY,deviceKey=process.env.DEVICE_SECRET;
if(!pathKey||!deviceKey||pathKey.length<32||deviceKey.length<32||pathKey===deviceKey){console.error('Defina MCP_PATH_KEY e DEVICE_SECRET diferentes, com pelo menos 32 caracteres.');process.exit(1)}
const pathToken=Buffer.from(pathKey,'utf8').toString('base64url');
function same(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y)}
const app=express();app.disable('x-powered-by');app.set('trust proxy',1);
app.use((req,res,next)=>{res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});next()});
// Keep connection metadata only; never log request URLs, keys, scene contents or tool arguments.
const limits=new Map();function rate(req,res,next){const ip=req.ip,now=Date.now();let x=limits.get(ip);if(!x||now-x.at>60000)x={at:now,count:0};x.count++;limits.set(ip,x);if(limits.size>5000)limits.clear();if(x.count>90)return res.status(429).json({error:'Muitas requisições'});next()}
app.use(rate);app.get('/',(_req,res)=>res.type('text/plain').send('Wblender MCP ativo. Para usar, configure o conector e conecte o celular.'));
app.get('/health',(_req,res)=>res.json({ok:true}));
let device=null,pending=null;
function rejectPending(reason){if(!pending)return;const p=pending;pending=null;clearTimeout(p.timer);p.cleanup();if(device&&device.readyState===WebSocket.OPEN){try{device.send(JSON.stringify({type:'cancel',id:p.id}))}catch{}}p.reject(new Error(reason))}
const http=createServer(app),wss=new WebSocketServer({noServer:true,maxPayload:32000,perMessageDeflate:false});
http.on('upgrade',(req,socket,head)=>{
 try{if(new URL(req.url,'http://local').pathname!=='/device'||wss.clients.size>=8){socket.destroy();return}wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req))}catch{socket.destroy()}
});
wss.on('connection',ws=>{
 let authenticated=false;const authTimer=setTimeout(()=>{if(!authenticated)ws.close(1008,'auth timeout')},8000);
 ws.on('error',()=>{});ws.on('message',raw=>{
  let msg;try{msg=JSON.parse(raw.toString())}catch{return ws.close(1008,'invalid')}
  if(!msg||typeof msg!=='object'||Array.isArray(msg))return ws.close(1008,'invalid');
  if(!authenticated){if(msg.type!=='auth'||!same(msg.key,deviceKey)){ws.close(1008,'auth');return}if(device&&device.readyState===WebSocket.OPEN){ws.send(JSON.stringify({type:'error',message:'Outro celular já está conectado.'}));ws.close(1008,'busy');return}authenticated=true;clearTimeout(authTimer);device=ws;ws.send(JSON.stringify({type:'ready'}));return}
  if(msg.type==='reply'&&pending&&pending.id===msg.id){const p=pending;pending=null;clearTimeout(p.timer);p.cleanup();if(typeof msg.text!=='string'||msg.text.length>20000)p.reject(new Error('Resposta do celular inválida'));else p.resolve({ok:msg.ok===true,text:msg.text})}
 });
 ws.on('close',()=>{clearTimeout(authTimer);if(device===ws){device=null;rejectPending('Celular desconectado. Nenhuma ação será repetida automaticamente.')}})
});
function dispatch(op,args,signal){
 if(signal.aborted)return Promise.reject(new Error('A chamada foi cancelada.'));
 if(!device||device.readyState!==WebSocket.OPEN)return Promise.reject(new Error('Wblender não está conectado. Abra o aplicativo e conecte o servidor.'));
 if(pending)return Promise.reject(new Error('Já existe um pedido aguardando aprovação no celular.'));
 return new Promise((resolve,reject)=>{const id=randomUUID(),cancel=()=>{if(pending&&pending.id===id)rejectPending('Chamada cancelada pelo cliente.')};const timer=setTimeout(()=>{if(pending&&pending.id===id)rejectPending('Tempo esgotado. Confira a cena antes de tentar novamente.')},45000);pending={id,resolve,reject,timer,cleanup:()=>signal.removeEventListener('abort',cancel)};signal.addEventListener('abort',cancel,{once:true});try{device.send(JSON.stringify({type:'request',id,op,args,expires:Date.now()+40000}))}catch{rejectPending('Falha ao enviar para o celular')}})
}
function asResult(r){return {content:[{type:'text',text:r.text}],isError:!r.ok}}
function makeMcp(signal){const s=new McpServer({name:'Wblender',version:'1.2.0'},{instructions:'Cada operação, inclusive leitura, exige aprovação na tela do celular. Nunca presuma sucesso após erro ou timeout. Não repita alterações sem perguntar à pessoa.'});
 const call=(op)=>async(args)=>{try{return asResult(await dispatch(op,args,signal))}catch(e){return {content:[{type:'text',text:String(e.message)}],isError:true}}};
 s.registerTool('listar_cena',{description:'Lê nomes, IDs, transformações e quantidade de bones dos objetos visíveis, após confirmação no celular.',inputSchema:{},annotations:{readOnlyHint:true,openWorldHint:false}},call('list'));
 s.registerTool('criar_forma',{description:'Cria uma peça simples na cena aberta, após confirmação no celular.',inputSchema:{tipo:z.enum(['cube','sphere','cylinder','cone','plane','barrel','torus','rock']),nome:z.string().min(1).max(40),cor:z.string().regex(/^#[0-9a-fA-F]{6}$/),posicao:z.tuple([z.number().min(-100).max(100),z.number().min(-100).max(100),z.number().min(-100).max(100)])},annotations:{destructiveHint:false,openWorldHint:false}},call('create'));
 s.registerTool('transformar_objeto',{description:'Define posição, rotação em graus e/ou escala de uma peça existente pelo ID de listar_cena, após aprovação.',inputSchema:{id:z.string().min(1).max(80),posicao:z.tuple([z.number().min(-100).max(100),z.number().min(-100).max(100),z.number().min(-100).max(100)]).optional(),rotacao:z.tuple([z.number().min(-360).max(360),z.number().min(-360).max(360),z.number().min(-360).max(360)]).optional(),escala:z.tuple([z.number().min(.05).max(20),z.number().min(.05).max(20),z.number().min(.05).max(20)]).optional()},annotations:{destructiveHint:false,openWorldHint:false}},call('transform'));
 s.registerTool('aplicar_textura_cartoon',{description:'Aplica textura procedural na peça existente (substitui a textura anterior), após aprovação.',inputSchema:{id:z.string().min(1).max(80),textura:z.enum(['cartoon_wood','cartoon_brick','cartoon_stone','cartoon_grass','cartoon_sand','cartoon_water','cartoon_roof','cartoon_cloud','cartoon_candy','cartoon_check','cartoon_metal','cartoon_lava'])},annotations:{destructiveHint:true,openWorldHint:false}},call('texture'));
 s.registerTool('criar_esqueleto',{description:'Cria um esqueleto simples do tipo humanoide ou corrente na peça pelo ID, substituindo bones existentes; exige aprovação.',inputSchema:{id:z.string().min(1).max(80),modelo:z.enum(['humanoide','corrente'])},annotations:{destructiveHint:true,openWorldHint:false}},call('rig'));
 return s}
app.post('/mcp/:key',express.json({limit:'32kb',strict:true}),async(req,res)=>{
 if(!same(req.params.key,pathToken))return res.status(404).json({error:'não encontrado'});
 // Browser cross-origin requests are never needed for the MCP endpoint.
 if(req.get('Origin'))return res.status(403).json({error:'Origin não permitido'});
 const controller=new AbortController(),server=makeMcp(controller.signal),transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
 res.on('close',()=>{controller.abort();transport.close().catch(()=>{});server.close().catch(()=>{})});
 try{await server.connect(transport);await transport.handleRequest(req,res,req.body)}catch{if(!res.headersSent)res.status(500).json({error:'erro MCP'})}
});
app.all('/mcp/:key',(req,res)=>{if(!same(req.params.key,pathToken))return res.status(404).end();res.set('Allow','POST').status(405).end()});
http.listen(process.env.PORT||10000,'0.0.0.0',()=>console.log('Wblender MCP iniciado'));
