/**
 * Padrão visual dos campos de entrada (modelo: FormCrm do erp-estoque).
 *
 * A moldura, o raio e o foco NÃO ficam aqui: vêm da regra "CAMPOS DE ENTRADA" do index.css, que vale para todo
 * input/select/textarea — moldura de 1px arredondada, barra de 2px à esquerda (âmbar obrigatório, verde opcional) e,
 * no foco, moldura de 2px na cor da barra. Estas classes cuidam de fundo (azul fraco, cinza quando bloqueado),
 * espaçamento e tipografia.
 */

/** Campo padrão de formulário e de filtros. A largura fica a cargo de quem usa. */
export const INPUT_CLASS =
  'bg-blue-500/[0.03] dark:bg-[#2b2e38] disabled:bg-stone-50 dark:disabled:bg-stone-800/80 p-2 px-3 text-xs font-medium text-stone-800 dark:text-stone-100 placeholder:text-stone-400 placeholder:font-normal transition-all';

/** Campo maior, usado na tela de login */
export const INPUT_CLASS_LG =
  'bg-blue-500/[0.03] dark:bg-[#2b2e38] disabled:bg-stone-50 dark:disabled:bg-stone-800/80 p-3 text-sm font-medium text-stone-800 dark:text-stone-100 placeholder:text-stone-400 placeholder:font-normal transition-all';

/** Rótulo acima do campo */
export const LABEL_CLASS = 'text-xs font-semibold text-stone-500 dark:text-stone-400';

/** Contêiner de um par rótulo + campo */
export const FIELD_CLASS = 'flex flex-col gap-1';

/** Texto auxiliar exibido abaixo do campo */
export const HINT_CLASS = 'text-[11px] font-medium text-stone-400 dark:text-stone-500';
