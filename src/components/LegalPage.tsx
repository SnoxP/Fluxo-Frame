import React from 'react';
import { ArrowLeft, FileText, ShieldCheck } from 'lucide-react';

export type LegalRoute = 'privacy' | 'terms';

interface LegalPageProps {
  mode: LegalRoute;
  onNavigate: (path: '/' | '/privacidade' | '/termos') => void;
}

export const LegalPage: React.FC<LegalPageProps> = ({ mode, onNavigate }) => {
  const isPrivacy = mode === 'privacy';

  return (
    <div className="min-h-screen bg-[#050712] text-slate-100 studio-ambient-bg px-4 py-10 sm:px-8">
      <div className="mx-auto max-w-3xl">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="inline-flex items-center gap-2 rounded-xl border border-indigo-300/[0.18] bg-[#0B1022]/90 px-3.5 py-2 text-xs font-semibold text-slate-200 transition-colors hover:border-indigo-400/60 hover:text-white"
          >
            <ArrowLeft className="h-4 w-4 text-sky-400" aria-hidden="true" />
            Voltar ao FluxoFrame
          </button>

          <div className="flex items-center gap-2 text-xs">
            <a
              href="/privacidade"
              onClick={(e) => {
                e.preventDefault();
                onNavigate('/privacidade');
              }}
              className={`rounded-lg px-3 py-1.5 font-medium transition-colors ${
                isPrivacy
                  ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-400/40'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Política de Privacidade
            </a>
            <a
              href="/termos"
              onClick={(e) => {
                e.preventDefault();
                onNavigate('/termos');
              }}
              className={`rounded-lg px-3 py-1.5 font-medium transition-colors ${
                !isPrivacy
                  ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-400/40'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Termos de Uso
            </a>
          </div>
        </div>

        <article className="rounded-2xl border border-indigo-300/[0.16] bg-[#0B1022]/90 p-6 sm:p-8 shadow-2xl space-y-6">
          <header className="flex items-start gap-3.5 border-b border-indigo-300/[0.12] pb-5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-indigo-400/35 bg-indigo-500/15 text-indigo-300">
              {isPrivacy ? (
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
              ) : (
                <FileText className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div>
              <h1 className="font-display text-2xl font-bold tracking-tight text-white">
                {isPrivacy ? 'Política de Privacidade — FluxoFrame' : 'Termos de Uso — FluxoFrame'}
              </h1>
              <p className="mt-1 text-xs text-slate-400">
                Última atualização: 01 de dezembro de 2026 · flux-frame / fluxo-frame.onrender.com
              </p>
            </div>
          </header>

          {isPrivacy ? (
            <div className="space-y-5 text-sm leading-relaxed text-slate-300">
              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  1. Visão Geral
                </h2>
                <p>
                  O <strong className="text-white">FluxoFrame</strong> é uma aplicação web para
                  interpolação de quadros em vídeo (aumento de FPS) utilizando a infraestrutura do
                  Google Colab e armazenamento direto na conta do próprio usuário no Google Drive.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  2. Dados Acessados via Conta Google
                </h2>
                <p>
                  Ao conectar sua conta Google voluntariamente no FluxoFrame, solicitamos apenas as
                  permissões estritamente necessárias para o funcionamento da ferramenta:
                </p>
                <ul className="list-disc pl-5 space-y-1.5 text-slate-300">
                  <li>
                    <strong className="text-white">Identificação básica de conta (e-mail e nome):</strong>{' '}
                    utilizada exclusivamente para exibir sua conta conectada na interface durante a sessão.
                  </li>
                  <li>
                    <strong className="text-white">Google Drive (escopo limitado drive.file):</strong>{' '}
                    utilizado apenas para criar a pasta dedicada <code>FluxoFrame</code>, enviar os
                    vídeos selecionados por você e salvar o vídeo interpolado resultante. O aplicativo{' '}
                    não lê, altera ou exclui outros arquivos ou pastas do seu Google Drive.
                  </li>
                  <li>
                    <strong className="text-white">Google Colab (escopo colaboratory):</strong>{' '}
                    utilizado apenas quando você aciona o processamento em GPU para executar o pipeline
                    de interpolação solicitado na sua própria sessão do Colab.
                  </li>
                </ul>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  3. Armazenamento, Segurança e Retenção
                </h2>
                <p>
                  O token de acesso Google é mantido exclusivamente na memória do navegador durante o
                  uso ativo e é descartado ao desconectar ou fechar a sessão. Não vendemos, alugamos ou
                  compartilhamos dados pessoais ou arquivos de vídeo dos usuários com terceiros.
                </p>
                <p>
                  Seus vídeos de entrada e saída permanecem sob seu controle total no seu Google Drive.
                  Ao excluir uma tarefa no FluxoFrame, perguntamos explicitamente se você também deseja
                  remover os arquivos correspondentes da pasta <code>FluxoFrame</code> no Drive.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  4. Conformidade com a Política da Google API
                </h2>
                <p>
                  O uso e a transferência pelo FluxoFrame de informações recebidas das APIs do Google
                  seguem a{' '}
                  <a
                    href="https://developers.google.com/terms/api-services-user-data-policy"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-400 underline hover:text-sky-300"
                  >
                    Google API Services User Data Policy
                  </a>
                  , incluindo os requisitos de Uso Limitado (<em>Limited Use requirements</em>).
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  5. Revogação de Acesso e Contato
                </h2>
                <p>
                  Você pode revogar as permissões concedidas ao FluxoFrame a qualquer momento em{' '}
                  <a
                    href="https://myaccount.google.com/permissions"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-400 underline hover:text-sky-300"
                  >
                    myaccount.google.com/permissions
                  </a>
                  . Dúvidas ou solicitações de suporte podem ser enviadas para{' '}
                  <a
                    href="mailto:pedronobreneto27@gmail.com"
                    className="text-sky-400 underline hover:text-sky-300"
                  >
                    pedronobreneto27@gmail.com
                  </a>
                  .
                </p>
              </section>
            </div>
          ) : (
            <div className="space-y-5 text-sm leading-relaxed text-slate-300">
              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  1. Aceitação dos Termos
                </h2>
                <p>
                  Ao acessar e utilizar o <strong className="text-white">FluxoFrame</strong>, você
                  concorda com estes Termos de Uso. Caso não concorde com algum ponto, não utilize o
                  serviço.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  2. Descrição do Serviço
                </h2>
                <p>
                  O FluxoFrame oferece uma interface para configurar parâmetros de interpolação de
                  quadros (como multiplicador de FPS, modelo de IA e codec de saída) e orquestrar o
                  processamento utilizando o Google Colab e o Google Drive conectados pelo próprio usuário.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  3. Responsabilidade pelo Conteúdo e Limites
                </h2>
                <p>
                  Você é o único responsável pelos vídeos enviados e processados por meio da sua conta e
                  deve garantir que possui os direitos necessários sobre o conteúdo, respeitando os
                  Termos de Serviço do Google Colab e do Google Drive.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  4. Disponibilidade e Isenção de Garantias
                </h2>
                <p>
                  O serviço é fornecido &ldquo;no estado em que se encontra&rdquo; (<em>as is</em>),
                  sujeito à disponibilidade de recursos gratuitos de hospedagem e das cotas de GPU da
                  conta Google Colab do usuário.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display text-base font-semibold text-white">
                  5. Contato
                </h2>
                <p>
                  Para suporte ou dúvidas sobre estes termos, entre em contato pelo e-mail{' '}
                  <a
                    href="mailto:pedronobreneto27@gmail.com"
                    className="text-sky-400 underline hover:text-sky-300"
                  >
                    pedronobreneto27@gmail.com
                  </a>
                  .
                </p>
              </section>
            </div>
          )}
        </article>
      </div>
    </div>
  );
};
