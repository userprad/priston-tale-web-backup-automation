# Backup persistente de priston-tale-web

Este repositório contém somente a automação. O conteúdo do projeto original permanece em [userprad/priston-tale-web-backup](https://github.com/userprad/priston-tale-web-backup), privado e independente, sem fork.

## Operação

- Agenda: a cada cinco minutos, nos minutos 2, 7, 12…57, em runner padrão `ubuntu-24.04`.
- Manual: **Actions → Backup persistente → Run workflow**, usando `main`.
- Origem pública, lida sem token: `https://github.com/sungam3d/priston-tale-web.git`.
- Destino: chave SSH exclusiva, com escrita em somente um repositório; secret criptografado `BACKUP_SSH_KEY`. A chave não tem vencimento programado. Revogue-a se houver suspeita de exposição.
- Actions está desativado no backup. Arquivos da origem nunca são executados, nem seus hooks, builds, submódulos ou workflows.
- A automação aceita somente os endereços fixados em `config.json` e somente eventos `schedule`/`workflow_dispatch` na branch `main` deste controlador.
- Atualização mensal em `heartbeat.txt` mantém atividade no controlador público, inclusive quando a origem está inacessível. O `GITHUB_TOKEN` temporário escreve apenas neste controlador.

Não é necessário computador ligado. O agendamento do GitHub é de melhor esforço: pode atrasar ou descartar execuções. Não existe garantia de capturar estados que surgem e desaparecem entre duas consultas. Não é possível recuperar commits que já estavam inacessíveis antes da primeira cópia.

## Organização e integridade

O destino usa uma branch própria `backup-control` como página inicial, com `README.md` e `state.json`. Cada captura alterada gera um commit com os nomes originais e seus IDs. O histórico deste arquivo registra também as exclusões na origem.

| Referência no backup | Finalidade |
| --- | --- |
| `source/<nome>` nas branches | Última ponta observada de cada branch original |
| `source/<nome>` nas tags | Objeto original de cada tag, preservando tags anotadas e assinaturas |
| `history/heads/<nome>/<SHA>` nas tags | Âncora permanente para cada ponta de branch observada |
| `history/tags/<nome>/<SHA>` nas tags | Âncora permanente para cada objeto de tag observado |
| `backup-control` | Registro privado das capturas bem-sucedidas |
| `backup-seed`, quando existir | Transferências técnicas em lotes para evitar o limite de 2 GiB por push |

Os nomes originais são codificados reversivelmente: `%` vira `%25`, e `/` vira `%2F`. Assim, a troca de `foo` por `foo/bar` não causa conflito e permite manter ambos. Os commits, árvores, blobs e objetos de tag originais não são reescritos; somente os nomes das referências recebem prefixo/codificação. Exemplo: `main` vira `source/main` e `feature/x` vira `source/feature%2Fx`.

As referências excluídas na origem permanecem na última ponta observada. Force pushes e tags substituídas atualizam `source/`, preservando as versões anteriores em `history/`. Não se usa `push --mirror`. Referências `source/` e `history/` nunca são excluídas pela sincronização.

A publicação usa uma transação `git push --atomic`, com `--force-with-lease` por referência. As âncoras históricas, os ponteiros atuais e o novo registro são publicados juntos, ou nenhum deles é alterado. Uma indisponibilidade, origem vazia, falha de fetch ou rejeição de push não altera o registro de sucesso. Lotes técnicos já transferidos podem permanecer após uma falha, sem substituir o backup anterior. Erros transitórios de push recebem no máximo três tentativas, com reconciliação dos IDs remotos; outros erros aguardam a próxima execução. Retomadas da primeira importação buscam apenas commits/árvores dos lotes e reaproveitam as referências de blobs já transferidos.

Antes da publicação é feita verificação de conectividade dos objetos. Depois, os IDs remotos são conferidos. Quando não há mudanças, apenas a origem, os ponteiros e o último registro pequeno são consultados; o conteúdo de vários GB não é baixado novamente. Tags técnicas temporárias `backup-transfer/<SHA>` identificam os blobs dos lotes diretamente durante o push, para reaproveitá-los mesmo sob caminhos diferentes. Somente essas tags técnicas são removidas depois da publicação validada; falhas de limpeza são retentadas, mantendo o backup válido.

## Restauração

Com sua conta autenticada no GitHub, para restaurar a branch `main`:

```sh
git clone --branch source/main https://github.com/userprad/priston-tale-web-backup.git restaurado
cd restaurado
git switch -c main
```

Para selecionar uma versão anterior já capturada:

```sh
git fetch origin '+refs/tags/history/*:refs/tags/history/*'
git switch -c recuperado history/heads/main/ID_DO_COMMIT
```

Consulte `state.json` e seu histórico na branch `backup-control` para identificar nomes e SHAs. `git clone --mirror` do **backup** baixa todas as suas referências, incluindo as âncoras antigas; mantenha esse clone protegido, pois contém o arquivo privado.

## Custos e limites

O controlador é público e usa runner padrão, gratuito segundo a [documentação de cobrança do GitHub Actions](https://docs.github.com/en/actions/concepts/billing-and-usage). A preferência por backup privado é mantida. Não há runners maiores, artifacts, caches públicos com dados privados ou serviço externo pago.

Cada execução sem mudanças faz somente verificações pequenas; há um único job, concorrência serial e timeout de 45 minutos. Mudanças exigem buscar os objetos do backup para uma transferência incremental segura. O primeiro envio usa lotes quando necessário para respeitar o limite de tamanho por push.

O projeto atual é tratado como Git comum. Se surgir Git LFS, a sincronização **falha antes de publicar uma captura incompleta**: objetos LFS exigem configuração e aprovação de limites de armazenamento/banda, potencialmente cobrados. A etapa `lfs-cost-approval-required` indica essa intervenção. Nenhuma cobrança LFS é habilitada automaticamente. Submódulos são preservados como referências Git; seus repositórios externos não fazem parte deste backup. Issues, releases/assets, PRs, wiki e configurações externas ao Git estão fora do escopo.

Uma única cópia na mesma plataforma não protege contra exclusão da conta, exclusão do destino, revogação da chave, sanções ou indisponibilidade geral do GitHub. Não há retenção com bloqueio inviolável: o proprietário continua podendo apagar seus próprios dados. Crescimento ilimitado do histórico pode exigir revisão dos limites de armazenamento da plataforma.

## Diagnóstico e manutenção

Consulte o resultado em Actions. Os logs são públicos e mostram apenas contagens/etapas; o stderr Git privado não é publicado. O registro privado `state.json` só muda após nova captura. Falhas de publicação tentam guardar detalhes na branch privada `backup-diagnostics`, sem alterar as referências capturadas.

| Etapa com falha | Ação |
| --- | --- |
| `reading-source` / `fetching-source` | Origem inacessível, privada ou removida: última cópia mantida; a agenda continua tentando sem procurar acesso adicional |
| `reading-backup` / `fetching-backup` | Confira existência do destino, deploy key com escrita e secret `BACKUP_SSH_KEY` |
| `validating-objects` | Verifique acesso a objetos Git completos; uma captura inválida não é publicada |
| `lfs-cost-approval-required` | Aprovar orçamento e implementar transferência/validação LFS antes de continuar |
| `seeding-large-import` / `publishing-atomic-transaction` | Verifique limites de push, armazenamento, proteção de referências e alterações simultâneas |
| `verifying-remote` | Confira os IDs remotos; o push atômico pode já ter concluído, e a próxima execução revalida |
| Heartbeat | Verifique permissão `contents: write` do workflow; corrija antes de 60 dias de inatividade |

Em caso de chave revogada: gere uma chave Ed25519, adicione a pública em **backup privado → Settings → Deploy keys → Allow write access**, e salve a privada em **controlador → Settings → Secrets and variables → Actions → BACKUP_SSH_KEY**. Nunca publique a chave ou cole-a em comentários/logs. Troca de chave SSH do próprio GitHub exige atualizar a chave pública de host fixada no workflow, após verificação na API oficial.

Não habilite workflows da origem no backup. Não adicione colaboradores não confiáveis com escrita no controlador: quem pode mudar este workflow pode usar a credencial de escrita do backup. A action checkout está fixada por SHA; revisões futuras devem verificar um novo SHA oficial antes de atualizar.

## Permissões do conteúdo original

Origem e créditos são mantidos no backup. Na implantação não foi encontrada licença geral na raiz; o README orienta explicitamente baixar/clonar o projeto. Isso não concede uma licença ampla sobre código ou dados de terceiros. O arquivo fica privado, sem republicação do jogo, sem remoção de avisos e sem tentativa de contornar permissões caso a origem se torne privada. Preserve também todos os avisos específicos existentes em subpastas. A automação não concede direitos adicionais sobre o conteúdo original.

## Validação local

Requer Node e Git com Git LFS instalado:

```sh
node --test tests/sync.test.mjs
```

O teste usa repositórios temporários e verifica cópia completa, tags anotadas, reescrita de histórico, exclusões, conflito de nomes, proteção de metadados, falha atômica, recuperação, idempotência, origem indisponível e bloqueio seguro de LFS. O servidor de teste limita cada pack a 32 KiB, abaixo dos dados totais, para verificar o reaproveitamento dos lotes. Nenhum teste escreve no repositório original.
