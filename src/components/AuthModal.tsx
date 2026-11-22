import React, { useState } from 'react';
import { Lock, LogIn, UserPlus, X } from 'lucide-react';
import type { UserAccount } from '../types/interpolation';

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onAuthSuccess: (token: string, workerToken: string, user: UserAccount) => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({ open, onClose, onAuthSuccess }) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const payload =
        mode === 'login'
          ? { email: email.trim(), password }
          : { name: name.trim(), email: email.trim(), password };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        token?: string;
        workerToken?: string;
        user?: UserAccount;
      };

      if (!res.ok || !data.token || !data.user) {
        throw new Error(data.error || 'Não foi possível autenticar.');
      }

      onAuthSuccess(data.token, data.workerToken || '', data.user);
      setPassword('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao autenticar.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-indigo-300/[0.16] studio-surface text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-indigo-300/[0.1] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Lock className="h-4 w-4 text-indigo-400" />
            <h2 id="auth-modal-title" className="font-display text-base font-semibold text-white">
              {mode === 'login' ? 'Entrar na Conta' : 'Criar Conta'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar janela de conta"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-6">
          <p className="text-xs text-slate-400 leading-relaxed">
            {mode === 'login'
              ? 'Entre para acessar e salvar seus vídeos interpolados no histórico da barra lateral.'
              : 'Crie uma conta para salvar todos os seus vídeos interpolados no seu histórico pessoal.'}
          </p>

          <div className="grid grid-cols-2 gap-1 rounded-lg border border-white/[0.07] bg-[#080B11] p-1">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setError(null);
              }}
              className={`rounded-md py-1.5 text-xs font-medium transition-colors ${
                mode === 'login' ? 'bg-[#161E2E] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Entrar
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('register');
                setError(null);
              }}
              className={`rounded-md py-1.5 text-xs font-medium transition-colors ${
                mode === 'register' ? 'bg-[#161E2E] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Criar Conta
            </button>
          </div>

          {mode === 'register' && (
            <div>
              <label htmlFor="auth-name" className="mb-1.5 block text-xs font-medium text-slate-300">
                Nome
              </label>
              <input
                id="auth-name"
                type="text"
                required
                minLength={2}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Seu nome"
                className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/70 focus:outline-none"
              />
            </div>
          )}

          <div>
            <label htmlFor="auth-email" className="mb-1.5 block text-xs font-medium text-slate-300">
              E-mail
            </label>
            <input
              id="auth-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="voce@exemplo.com"
              className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/70 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="auth-password" className="mb-1.5 block text-xs font-medium text-slate-300">
              Senha
            </label>
            <input
              id="auth-password"
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Mínimo de 6 caracteres"
              className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/70 focus:outline-none"
            />
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-rose-400">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 border-t border-indigo-300/[0.1] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-indigo-300/[0.16] px-4 py-2 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="btn-indigo-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-60"
            >
              {mode === 'login' ? <LogIn className="h-3.5 w-3.5" /> : <UserPlus className="h-3.5 w-3.5" />}
              {submitting ? 'Aguarde...' : mode === 'login' ? 'Entrar' : 'Criar Conta'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
