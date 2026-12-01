import { Link, useLocation } from "react-router";
import { PUBLIC_MAIN_CONTENT_ID, PublicSkipLink } from "@/components/marketing/PublicSkipLink";

const company = "LEANDRO MARCOS PRADO LTDA";

export function LegalPage() {
  const { pathname } = useLocation();
  const accountDeletion = pathname === "/excluir-conta";
  // Os Termos de Uso existiam apenas num diálogo da tela de login, sem endereço
  // próprio — e o checkout pede que o cliente os aceite. Um aceite com efeito
  // legal precisa de um link estável para reler depois. O texto é o mesmo,
  // reaproveitado, para não haver duas versões divergentes do mesmo documento.
  const terms = pathname === "/termos";

  return (
    <>
    <PublicSkipLink />
    <main
      id={PUBLIC_MAIN_CONTENT_ID}
      tabIndex={-1}
      className="min-h-screen bg-background px-5 py-10 text-foreground focus:outline-none"
    >
      <article className="mx-auto max-w-3xl space-y-7 rounded-2xl border bg-card p-6 shadow-sm sm:p-10">
        <header className="space-y-2 border-b pb-6">
          <Link className="inline-flex min-h-[24px] items-center text-sm font-medium text-primary hover:underline" to="/">← Voltar ao DZ23</Link>
          <h1 className="text-3xl font-bold tracking-tight">
            {terms
              ? "Termos de Uso"
              : accountDeletion
                ? "Exclusão de conta e dados"
                : "Política de Privacidade"}
          </h1>
          <p className="text-sm text-muted-foreground">Última atualização: 12 de agosto de 2026</p>
        </header>

        {terms ? <TermsOfUse /> : accountDeletion ? <AccountDeletion /> : <PrivacyPolicy />}

        <footer className="border-t pt-6 text-sm text-muted-foreground">
          <p>{company} · CNPJ 64.339.333/0001-22 · Águas Lindas de Goiás — GO.</p>
          <p className="mt-2">
            {terms ? "Dúvidas sobre estes termos" : "Dúvidas sobre privacidade"}: contato@dz23.com.br.
          </p>
          <p className="mt-2">
            <Link className="inline-flex min-h-[24px] items-center text-primary hover:underline" to={terms ? "/privacidade" : "/termos"}>
              {terms ? "Ler a Política de Privacidade" : "Ler os Termos de Uso"}
            </Link>
          </p>
        </footer>
      </article>
    </main>
    </>
  );
}

/**
 * O mesmo texto que a tela de login mostra no diálogo "Termos de Uso".
 * Reaproveitado em vez de reescrito: duas versões do mesmo documento legal
 * divergem com o tempo, e é este que o cliente aceita no checkout.
 */
function TermsOfUse() {
  return (
    <section className="space-y-4 text-sm leading-relaxed text-muted-foreground">
      <p>
        Ao acessar a DZ23, o usuário se compromete a utilizar a plataforma apenas para operações
        lícitas da sua empresa, mantendo seus dados de acesso protegidos.
      </p>
      <p>
        Recursos sujeitos a plano, limites e permissões são liberados conforme a licença ativa da
        empresa. A DZ23 pode bloquear uso abusivo, tentativas de fraude ou violação de segurança.
      </p>
      <p>
        A contratação de planos pagos, os valores e o ciclo de cobrança são apresentados no
        checkout antes da confirmação, e o cancelamento pode ser solicitado pelos canais oficiais
        de atendimento.
      </p>
    </section>
  );
}

function AccountDeletion() {
  return <div className="space-y-5 leading-7">
    <section><h2 className="text-xl font-semibold">Como solicitar</h2><p>Entre no DZ23, abra <strong>Configurações → Privacidade e LGPD</strong> e selecione <strong>Solicitar exclusão</strong>. O painel autentica a identidade, registra a solicitação e permite acompanhar ou cancelar enquanto ela estiver em revisão.</p></section>
    <section><h2 className="text-xl font-semibold">Se você não consegue entrar</h2><p>Envie a solicitação para contato@dz23.com.br usando o e-mail cadastrado. Para impedir fraude e exclusão indevida, pediremos somente os dados necessários para confirmar a titularidade.</p></section>
    <section><h2 className="text-xl font-semibold">O que será excluído</h2><p>Conta, perfil e dados pessoais associados serão apagados ou anonimizados após a validação. Dados que precisem ser mantidos por obrigação legal, fiscal, prevenção a fraude, segurança ou exercício regular de direitos ficam bloqueados e são eliminados ao final do prazo aplicável.</p></section>
    <section><h2 className="text-xl font-semibold">Prazo e efeito</h2><p>A solicitação entra em revisão e seu andamento fica disponível no painel. A conclusão encerra o acesso e pode ser irreversível. Antes de confirmar, exporte os dados que precisar na mesma área de Privacidade e LGPD.</p></section>
  </div>;
}

function PrivacyPolicy() {
  return <div className="space-y-5 leading-7">
    <section><h2 className="text-xl font-semibold">Quem controla os dados</h2><p>{company} opera o DZ23 e trata dados pessoais conforme a LGPD para fornecer, proteger e melhorar a plataforma contratada.</p></section>
    <section><h2 className="text-xl font-semibold">Dados tratados</h2><p>Podemos tratar dados cadastrais, autenticação e sessões, empresa e equipe, contatos inseridos pelo cliente, registros operacionais, comunicações, arquivos, preferências, telemetria de segurança, cobrança e integrações habilitadas.</p></section>
    <section><h2 className="text-xl font-semibold">Finalidades e bases</h2><p>Usamos os dados para executar o contrato, autenticar usuários, prestar suporte, operar módulos e integrações, prevenir fraude, manter auditoria e segurança, cumprir obrigações legais e, quando aplicável, atender consentimentos e interesses legítimos avaliados.</p></section>
    <section><h2 className="text-xl font-semibold">Compartilhamento e operadores</h2><p>Dados são compartilhados apenas com provedores necessários à infraestrutura, pagamentos, comunicação e integrações escolhidas pelo cliente, sob controles contratuais e de segurança. Não vendemos dados pessoais.</p></section>
    <section><h2 className="text-xl font-semibold">Retenção e segurança</h2><p>Aplicamos controle de acesso, isolamento por empresa, criptografia quando aplicável, registros de auditoria e retenção proporcional à finalidade ou obrigação legal. Nenhum sistema elimina completamente o risco, por isso monitoramos e corrigimos incidentes continuamente.</p></section>
    <section><h2 className="text-xl font-semibold">Direitos do titular</h2><p>O titular pode solicitar confirmação, acesso, correção, portabilidade quando aplicável, informação sobre compartilhamento, revogação de consentimento e exclusão. Usuários autenticados encontram exportação e exclusão em <strong>Configurações → Privacidade e LGPD</strong>.</p><p className="mt-4">{/* inline-flex com altura mínima: como link de texto corrido
      ele media 18px de altura, abaixo dos 24px que a WCAG 2.2 exige para alvo de
      toque, e é o caminho de um direito do titular — precisa ser fácil de acertar. */}
      <Link className="inline-flex min-h-[24px] items-center font-medium text-primary hover:underline" to="/excluir-conta">Consulte as instruções públicas para excluir conta e dados.</Link></p></section>
  </div>;
}
