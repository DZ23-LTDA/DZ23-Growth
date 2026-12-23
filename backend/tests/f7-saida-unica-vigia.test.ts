import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F7-B1 (R-F7-05 e 14): NENHUMA mensagem sai do DZ23 por outro caminho. Este vigia lê todo o código da API e reprova qualquer lugar
 * que chame um provedor de mensagens e não esteja no inventário abaixo. Cada linha diz por onde sai, por que pode e quem é o dono.
 *   porta     é a própria saída (cliente ou adaptador do provedor);
 *   fila      quem despacha a fila única do atendimento;
 *   regua     SMS e e-mail da cobrança: reserva própria no banco. O WhatsApp da cobrança sai pela fila (R-F7-47);
 *   sistema   e-mail ou aviso que não é conversa com cliente por WhatsApp;
 *   sem_uso   código antigo que ninguém instancia (o teste confere);
 *   pendente  ainda sai direto; tem dono e tarefa. A F7 não fecha com nenhum.
 */
type Kind = 'porta' | 'fila' | 'regua' | 'sistema' | 'sem_uso' | 'pendente';
type Exit = { kind: Kind; owner: string; why: string };
const EXITS: Readonly<Record<string, Exit>> = {
  'whatsapp/meta-whatsapp.client.ts': { kind: 'porta', owner: 'B1', why: 'cliente HTTP da Meta' },
  'ai/sofia/channels/sofia-channel.adapters.ts': { kind: 'porta', owner: 'B1', why: 'adaptadores da Meta e da Evolution' },
  'routes/whatsapp/whatsapp-outbound.handlers.ts': { kind: 'fila', owner: 'B1', why: 'envio de uma linha já reclamada da fila' },
  'plugins/public-inbox.ts': { kind: 'fila', owner: 'B1', why: 'provedores registrados na fila' },
  'dunning/channels/sms.channel.ts': { kind: 'regua', owner: 'F3', why: 'SMS da cobrança' },
  'dunning/channels/email.channel.ts': { kind: 'regua', owner: 'F3', why: 'e-mail da cobrança, da nota e dos relatórios' },
  'dunning/dunning.job.ts': { kind: 'regua', owner: 'F3', why: 'monta o SMS e o e-mail da cobrança; o WhatsApp vai para a fila (R-F7-47)' },
  'integration-connections/email-integration.consumer.ts': { kind: 'porta', owner: 'F0', why: 'e-mail pela conexão da empresa (Resend e SMTP)' },
  'plugins/public-integration-connections.ts': { kind: 'sistema', owner: 'F0', why: 'e-mail escrito por quem administra a conexão' },
  'auth/account-flows/password-reset-email.dispatcher.ts': { kind: 'sistema', owner: 'F0', why: 'troca de senha' },
  'billing/provisioning/onboarding-email.sender.ts': { kind: 'sistema', owner: 'F0', why: 'primeiro acesso' },
  'plugins/public-push.ts': { kind: 'sistema', owner: 'F0', why: 'aviso no aparelho de quem usa o DZ23' },
  'whatsapp/meta-whatsapp.pipeline.ts': { kind: 'sem_uso', owner: 'C1', why: 'caminho antigo da Sofia' },
  'ai/sofia/channels/sofia-channel.gateway.ts': { kind: 'pendente', owner: 'C1', why: 'a resposta da Sofia ainda sai direto (D-5)' },
  'agent-executions/builtin-agent-tools.ts': { kind: 'pendente', owner: 'C5', why: 'whatsapp.send_text (R-F7-14)' },
};

const SENDERS: ReadonlyArray<[string, RegExp]> = [
  ['cliente da Meta', /new\s+MetaWhatsAppClient\s*\(/u],
  ['envio pelo cliente da Meta', /\.\s*send(?:Text|Template|Audio|Image|Document)Message\s*\(/u],
  ['endereço de envio da Meta', /\}\/messages[`'"]|\+\s*[`'"]\/messages[`'"]/u],
  ['Evolution', /\/message\/send\w+/u],
  ['adaptador de canal', /(?<!function\s)createSofiaChannelAdapter\s*\(|new\s+\w*ChannelAdapter\s*\(/u],
  ['envio de WhatsApp', /(?<!function\s)sendWhatsAppForScope\s*\(/u],
  ['canal da cobrança', /new\s+(?:MetaWhatsAppTemplateChannel|ZenviaSmsChannel|ResendCompatibleEmailChannel)\s*\(/u],
  ['Resend', /api\.resend\.com\/emails|[`'"]\/emails[`'"]|\}\/emails`/u],
  ['SMTP', /createTransport\s*\(|\.sendMail\s*\(/u],
  ['e-mail da conexão', /\.\s*send(?:Resend|Smtp)Email\s*\(/u],
  ['aviso no aparelho', /webpush\.sendNotification\s*\(/u],
];
/** Só constroem ou conferem, nunca enviam. */
const NOT_SENDERS: Readonly<Record<string, string>> = {
  'security/rotation-verifier/email-rotation-verifier.adapter.ts': 'confere a chave na troca de segredos, com corpo inválido de propósito',
  'reports/schedules/report-email.ts': 'monta o canal de e-mail do relatório agendado (dunning/channels/email.channel.ts envia)',
};

const root = fileURLToPath(new URL('../api/src/', import.meta.url));
const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/.*$/gmu, '$1');
const sendersIn = (source: string) => SENDERS.filter(([, pattern]) => pattern.test(withoutComments(source))).map(([name]) => name);
const code = (path: string) => readFileSync(join(root, path), 'utf8');

describe('F7-B1: vigia da saída única', () => {
  const found = files.map((path) => [path, sendersIn(code(path))] as const).filter(([, senders]) => senders.length > 0);

  it('todo lugar que envia está no inventário, e o inventário não tem linha morta', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(found.filter(([path]) => !(path in EXITS) && !(path in NOT_SENDERS)).map(([path, senders]) => `${path}: ${senders.join(', ')}`)).toEqual([]);
    expect([...Object.keys(EXITS), ...Object.keys(NOT_SENDERS)].filter((path) => !found.some(([item]) => item === path))).toEqual([]);
  });

  it('o que ainda sai direto tem dono: só a Sofia (C1) e whatsapp.send_text (C5)', () => {
    expect(Object.entries(EXITS).filter(([, exit]) => exit.kind === 'pendente').map(([path, exit]) => [path, exit.owner]))
      .toEqual([['ai/sofia/channels/sofia-channel.gateway.ts', 'C1'], ['agent-executions/builtin-agent-tools.ts', 'C5']]);
  });

  it('o caminho antigo da Sofia continua sem uso', () => {
    const used = files.filter((path) => path !== 'whatsapp/meta-whatsapp.pipeline.ts' && /new\s+(?:MetaWhatsAppInboundPipeline|SofiaNativePipelineService)\s*\(/u.test(withoutComments(code(path))));
    expect(used).toEqual([]);
  });

  it('a fila pergunta à política ao enfileirar e ao despachar; a cobrança, antes de reservar e antes do provedor', () => {
    expect(code('omnichannel/drizzle-omnichannel.repository.ts').match(/this\.policy\.decide\(/gu)).toHaveLength(2);
    expect(code('omnichannel/outbound-dispatch.service.ts')).toContain('checkOutboundPolicy');
    expect(code('dunning/dunning.service.ts').match(/await this\.whatsappRefusal\(/gu)).toHaveLength(2);
  });

  it('R-F7-47: nada na cobrança fala com a Meta; a política da fila reconfere a parcela', () => {
    expect(files.filter((path) => path.startsWith('dunning/') && /MetaWhatsApp(?:Client|TemplateChannel)/u.test(withoutComments(code(path))))).toEqual([]);
    expect(code('plugins/public-inbox.ts')).toContain('dunningOutboundPolicy(');
    expect(code('dunning/whatsapp-queue.ts')).toContain('dunningOutboundPolicy(deps.repository, deps.now)');
  });

  it.each([
    ['const c = new MetaWhatsAppClient({});', 'cliente da Meta'], ['await client.sendTextMessage({ to });', 'envio pelo cliente da Meta'], ['fetch(`${base}/${id}/messages`)', 'endereço de envio da Meta'],
    ['fetch(`${url}/message/sendText/${i}`)', 'Evolution'], ['await sendWhatsAppForScope(app, x)', 'envio de WhatsApp'], ['createSofiaChannelAdapter(p, c)', 'adaptador de canal'],
    ["fetch('https://api.resend.com/emails')", 'Resend'], ['nodemailer.createTransport({})', 'SMTP'], ['webpush.sendNotification(a)', 'aviso no aparelho'], ['consumer.sendSmtpEmail(a, b)', 'e-mail da conexão'],
  ])('pega um envio direto novo: %s', (source, name) => {
    expect(sendersIn(source)).toContain(name);
    expect(sendersIn(`// ${source}`)).toEqual([]);
  });
});
