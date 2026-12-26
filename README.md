# VELMORRA — Multiplayer (servidor autoritativo)

## Deploy em um clique (Render free)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/PoxaRicky/velmorra-multiplayer)

Clique no botão, entre com sua conta Render/GitHub, confira plano **Free** e confirme o deploy. Depois abra `https://SEU-SERVICO.onrender.com/health`.

Estado honesto: **código pronto e testado localmente com dois clientes.** Online real só depois do deploy acima, apontar o cliente do jogo para a URL pública e testar com dois navegadores/redes.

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

## Falta para ele e um amigo testarem online

1. Henrique escolher hospedagem e criar a conta dele nela.
2. Publicar este servidor e guardar a URL pública.
3. Integrar `src/client.mjs` na UI do jogo atrás de feature flag, sem fingir
   online antes do servidor responder.
4. Teste com dois navegadores/redes: co-op, X1, invasão, queda e reconexão.
5. Login OIDC e banco persistente antes de abrir para mais gente.
