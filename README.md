# VELMORRA — Multiplayer (servidor autoritativo)

Estado: **hospedado no Render free** em
https://velmorra-multiplayer.onrender.com e ligado ao jogo em
https://poxaricky.github.io/velmorra/?mp=1. O plano gratuito dorme sem uso,
então o primeiro acesso pode demorar cerca de um minuto.

## O que já funciona

- Salas por código `VEL-XXXX-XXXX`, uso limitado, expiração de 30 min.
- Co-op de campanha para 2, X1 1×1 e invasão com até 2 invasores.
- Servidor autoritativo a 20 Hz: cliente manda intenção; servidor decide
  posição, stamina, dano, morte, objetivo e vitória.
- Anti-cheat básico: velocidade, alcance, cooldown, stamina, sequência de
  inputs, rate-limit e tamanho máximo de mensagem. Dano/vida/teleporte vindos
  do cliente são ignorados.
- Invasão só com opt-in do defensor; IA defensora a partir de snapshot
  consentido, rotulada como IA, revogação apaga o snapshot.
- Persistência de base/exército com tetos do servidor, guildas com papéis e
  permissões, registro de resultados.
- Conta convidada para teste fechado. Login real posterior: OIDC (Google),
  sem guardar senha; esta camada já separa conta, consentimento e perfil.

## Rodar local

```bash
npm test
npm start          # http://localhost:8787/health
```

Cliente browser em `src/client.mjs` (`VelmorraMP`): criar conta convidada,
criar sala, amigo entra pelo código, `sendInput({move, action})`.

## Hospedagem gratuita — decisão do Henrique

O GitHub Pages atual é estático e não roda este servidor. Opções sem gastar
agora, todas exigindo conta dele (não criar em nome dele):

1. **Render (plano free)** — sobe este Node direto com `render.yaml`. Contra:
   dorme sem uso (primeiro acesso demora) e disco é efêmero, então base/guilda
   precisam migrar para banco externo antes de valer como progresso real.
2. **Cloudflare Workers + Durable Objects (free)** — melhor latência e salas
   com estado, mas exige adaptar este servidor para o runtime da Cloudflare.
3. **VPS pequena paga depois** — controle total e disco persistente; só quando
   o teste com amigo provar que vale.

Recomendação: testar primeiro local/rede do notebook com um amigo, depois
Render free para beta fechado, e só então decidir banco + login OIDC.

## Próximos passos

1. Login OIDC e banco persistente antes de abrir para mais gente.
2. Migrar base/guilda do disco efêmero do Render free para banco externo
   antes de tratar esse progresso como permanente.

## Atualização 2026-12-26 — mundos públicos, conta, nick único, amigos

- **Servidores públicos** (`GET /worlds`): Campanha Pública — Vale das Cinzas
  (mundo persistente, até **20 jogadores**, fila quando cheio), Co-op Público
  e Arena X1 (pareamento automático). Lista traz nome, modo, região, online,
  capacidade e fila. O mundo é **recriado automaticamente ao acordar** no
  Render free; presença/mundo não sobrevivem ao sono do plano gratuito.
- **Mapa tipo MMO (fundação)**: mundo autoritativo com 5 biomas por região
  (Vale das Cinzas, Enseada do Sal, Floresta Velada, Picos do Exílio, Cripta
  Funda), presença por área no cliente e limite de 20 — sem promessa de MMO
  massivo no plano gratuito. Próximo passo real: banco persistente + shards
  por bioma quando sair do free.
- **Conta do jogador sem senha**: nick **único no servidor** (normaliza
  maiúsculas, acentos e espaços — "Hénrique" = "henrique"), avatar, código de
  amigo `VELM-XXXXXX`, código de recuperação mostrado uma vez e guardado só
  como hash (rotaciona a cada recuperação), sessão por token com hash.
- **Amigos/presença/convites/conquistas**: adicionar por código ou nick,
  online/offline, convidar para co-op/X1/invasão/mundo, perfil com selos,
  campanha/base/histórico quando houver, privacidade (mostrar online/perfil).
- **Sala privada secundária**: código + **link de convite**
  `https://poxaricky.github.io/velmorra/?mp=1&join=VEL-XXXX-XXXX`, expira em
  30 min, limite de jogadores validado no servidor (`/rooms/check` explica
  sala inexistente/expirada/cheia antes do WebSocket — nada de erro cru).
- **Vincular Google/GitHub**: fluxo OIDC/OAuth pronto (`/auth/providers`,
  `/auth/link/start`, `/auth/:provider/callback`), sem pedir senha no jogo e
  sem guardar credencial. Para ativar, o dono cria o app no provedor e põe
  no Render: `GOOGLE_CLIENT_ID/SECRET` e/ou `GITHUB_CLIENT_ID/SECRET`, com
  redirect URI `https://velmorra-multiplayer.onrender.com/auth/<provedor>/callback`.
  Sem isso, o jogo mostra "ainda não configurado" — não finge login.
- **Limite honesto do beta**: no Render free o disco é efêmero; ao dormir/
  redeployar, contas/nicks/amigos podem reiniciar. Antes de abrir para muita
  gente: banco externo persistente. Rate-limits por IP em conta/nick/amigos.

## Diagnóstico do erro de 2026-12-26 ("Falha no WebSocket")

Health OK e co-op/X1 funcionavam por script; o cliente antigo mostrava erro
cru genérico para qualquer recusa do upgrade (sala expirada/apagada ao fechar
a aba do anfitrião, sala cheia, código errado, conexão duplicada). Correção:
pré-checagem `/rooms/check` com motivo em português, reconexão automática com
backoff, conexão duplicada do mesmo jogador substitui a antiga, e status
amigável enquanto o servidor gratuito acorda.
