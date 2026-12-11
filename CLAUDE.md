# erp-nfe

- Perfil do Master (`sys_perfis.acessos`, só para `nivel = 'user'`): `server/perfilOpcoes.ts` (sigla NFE) devolve as opções do menu liberadas (chaves do `TELAS_MODULOS.NFE` do Master, ex.: `/painel`; null = todas). O front recebe `opcoes` em `/api/meta`, esconde as opções não liberadas do menu e abre na primeira liberada. Só menu e tela inicial: as APIs de emissão não mudam.

- Login: "Manter Conectado" (toggle; ligado, o token vale 30 dias e fica no localStorage; desligado, 12 h no sessionStorage), último CNPJ/usuário no navegador (`bmnfe_ultimo_login`) e senha lembrada: o login devolve `lembrete` (senha cifrada AES-GCM com chave derivada do `SESSION_SECRET`, presa a cnpj:usuário) e o navegador manda ele no lugar da senha. Sair não apaga nem o último login nem o lembrete (só o "Limpar").
