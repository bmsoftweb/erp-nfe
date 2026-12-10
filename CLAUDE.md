# erp-nfe

- Perfil do Master (`sys_perfis.acessos`, só para `nivel = 'user'`): `server/perfilOpcoes.ts` (sigla NFE) devolve as opções do menu liberadas (chaves do `TELAS_MODULOS.NFE` do Master, ex.: `/painel`; null = todas). O front recebe `opcoes` em `/api/meta`, esconde as opções não liberadas do menu e abre na primeira liberada. Só menu e tela inicial: as APIs de emissão não mudam.
