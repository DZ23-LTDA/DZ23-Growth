/**
 * Vigia estático: nenhuma chamada a terceiro com transação do banco aberta.
 *
 * Lê o programa inteiro com o verificador de tipos e segue as chamadas a partir de cada função executada dentro de uma transação, até
 * uma função que fala com a rede. Não depende de o teste passar pelo caminho, nem do nome de quem chama:
 *
 * - Transação: o retorno entregue a `.transaction(...)` do drizzle, a função que faz `query('BEGIN')` e, por ponto fixo, a toda função que repassa o seu próprio parâmetro para
 *   dentro de uma (`withTenantScope(escopo, aqui)` e as que o embrulham).
 * - Terceiro: `fetch`, qualquer função que devolva resposta HTTP, e função assíncrona das bibliotecas de rede em PACOTES_DE_REDE.
 * - Porta (interface ou tipo de função): segue para tudo o que o código entrega naquele lugar (classe que implementa, objeto literal, argumento).
 * - Chamada indireta: `.call`, `.apply`, `.bind`, `objeto['nome']()`, dicionário, lista e `Map` de funções, e função devolvida por outra.
 *
 * O que ele NÃO enxerga, e devolve em `semDono` o que conseguir contar: valor sem tipo (`any`, `import()` de nome calculado), evento (`emit`),
 * `BEGIN` escrito dentro de uma função auxiliar que recebe o texto, e função guardada em coleção montada aos poucos fora de um literal.
 */
import ts from 'typescript';
import path from 'node:path';

const PACOTES_DE_REDE = /node_modules\/(?:stripe|@aws-sdk|@smithy|nodemailer|@types\/nodemailer|web-push|@types\/web-push|undici|undici-types|ws|@types\/ws|oci-[a-z]+)\//u;
const MODULOS_DO_NODE = /node_modules\/@types\/node\/(?:http|https|http2|net|tls|dns|dns\/promises|dgram|child_process)\.d\.ts$/u;
const FUNCOES_DO_NODE = /^(?:request|get|connect|createConnection|lookup|resolve.*|reverse|spawn|exec|execFile|fork)$/u;
const CHAMAR_INDIRETO = /^(?:call|apply|bind)$/u;
const PERCORRER = /^(?:map|forEach|flatMap|filter|some|every|find|reduce)$/u;

export type ChamadaNaTransacao = {
  /** Função (arquivo > nome) que abre a transação. */
  origem: string;
  /** Função que fala com a rede. */
  destino: string;
  /** Caminho de chamadas, da transação até a rede. */
  caminho: string[];
};

type Funcao = ts.FunctionLikeDeclaration;
type Regiao = { corpo: ts.Node; dona: Funcao | undefined; onde: ts.Node };

const comCorpo = (node: ts.Node): node is Funcao => ts.isFunctionLike(node) && 'body' in node && Boolean((node as Funcao).body);

export function abrirPrograma(raiz: string): ts.Program {
  const config = ts.readConfigFile(path.join(raiz, 'tsconfig.json'), ts.sys.readFile);
  const lido = ts.parseJsonConfigFileContent(config.config, ts.sys, raiz);
  return ts.createProgram(lido.fileNames, { ...lido.options, noEmit: true, declaration: false, sourceMap: false });
}

export function chamadasNaTransacao(program: ts.Program, raiz: string, opcoes: { arquivos?: RegExp } = {}): {
  achados: ChamadaNaTransacao[]; transacoes: number; quemFalaComARede: string[]; semDono: string[];
} {
  const checker = program.getTypeChecker();
  const fontes = program.getSourceFiles().filter((file) => !file.isDeclarationFile && !file.fileName.includes('node_modules'));
  const rel = (file: ts.SourceFile): string => path.relative(raiz, file.fileName).replaceAll('\\', '/');

  // 1. Quem é entregue em cada porta: declaração da propriedade, do método ou do parâmetro → funções. A chave é a declaração, não o símbolo:
  // `Pick<Porta, 'enviar'>`, união, interseção e tipo genérico criam símbolos novos para a mesma declaração.
  const entregues = new Map<ts.Declaration, Set<ts.Node>>();
  const real = (symbol: ts.Symbol | undefined): ts.Symbol | undefined =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const entregar = (porta: ts.Symbol | undefined, node: ts.Node | undefined): void => {
    if (!node) return;
    for (const declaracao of porta?.declarations ?? []) {
      const lista = entregues.get(declaracao) ?? new Set<ts.Node>();
      lista.add(node);
      entregues.set(declaracao, lista);
    }
  };
  const propriedades = (type: ts.Type, name: string): ts.Symbol[] => {
    const partes = type.isUnionOrIntersection() ? type.types : [type];
    return partes.flatMap((parte) => checker.getPropertyOfType(parte, name) ?? []);
  };
  const simples = (expr: ts.Expression): ts.Expression => {
    let atual = expr;
    while (ts.isParenthesizedExpression(atual) || ts.isAsExpression(atual) || ts.isNonNullExpression(atual) || ts.isSatisfiesExpression(atual)) atual = atual.expression;
    return atual;
  };
  const alternativas = (expr: ts.Expression): ts.Expression[] => {
    const atual = simples(expr);
    if (ts.isConditionalExpression(atual)) return [...alternativas(atual.whenTrue), ...alternativas(atual.whenFalse)];
    if (ts.isBinaryExpression(atual) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(atual.operatorToken.kind)) {
      return [...alternativas(atual.left), ...alternativas(atual.right)];
    }
    return [atual];
  };

  // Objeto já pronto entregue onde se espera outro tipo (`financeiro: portaDoRazao(...)`): cada função do tipo esperado passa a valer também a
  // de mesmo nome do objeto entregue.
  const ligados = new Map<ts.Declaration, Set<ts.Symbol>>();
  const paresVistos = new Map<ts.Type, Set<ts.Type>>();
  const doProduto = (type: ts.Type): boolean => Boolean((type.aliasSymbol ?? type.symbol)?.declarations?.some((d) => !d.getSourceFile().isDeclarationFile));
  const ligar = (esperado: ts.Type, entregue: ts.Type, nivel: number): void => {
    for (const alvo of (esperado.isUnion() ? esperado.types : [esperado])) {
      if (alvo === entregue || nivel > 3 || !(alvo.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || !doProduto(alvo) || entregue.flags & ts.TypeFlags.Any) continue;
      const vistos = paresVistos.get(alvo) ?? new Set<ts.Type>();
      if (vistos.has(entregue)) continue;
      paresVistos.set(alvo, vistos.add(entregue));
      for (const porta of checker.getPropertiesOfType(alvo)) {
        const origem = checker.getPropertyOfType(entregue, porta.name);
        if (!origem || origem === porta || origem.valueDeclaration === porta.valueDeclaration) continue;
        for (const declaracao of porta.declarations ?? []) {
          const lista = ligados.get(declaracao) ?? new Set<ts.Symbol>();
          ligados.set(declaracao, lista.add(origem));
        }
        ligar(checker.getNonNullableType(checker.getTypeOfSymbol(porta)), checker.getNonNullableType(checker.getTypeOfSymbol(origem)), nivel + 1);
      }
    }
  };
  const ligarExpressao = (expr: ts.Expression | undefined): void => {
    if (!expr) return;
    for (const valor of alternativas(expr)) {
      if (ts.isObjectLiteralExpression(valor) || ts.isFunctionLike(valor) || ts.isLiteralExpression(valor)) continue;
      const esperado = checker.getContextualType(valor);
      if (esperado) ligar(checker.getNonNullableType(esperado), checker.getNonNullableType(checker.getTypeAtLocation(valor)), 0);
    }
  };

  const chamadas: ts.CallLikeExpression[] = [];
  const visitar = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) (node.arguments ?? []).forEach(ligarExpressao);
    if (ts.isPropertyAssignment(node) || (ts.isVariableDeclaration(node) && node.type)) ligarExpressao(node.initializer);
    if (ts.isReturnStatement(node)) ligarExpressao(node.expression);
    // `{ ...(efeitos ? { efeitos } : {}) }`: o espalhado não tem tipo esperado próprio; vale o do objeto em volta.
    if (ts.isSpreadAssignment(node)) {
      const esperado = checker.getContextualType(node.parent);
      if (esperado) for (const valor of alternativas(node.expression)) ligar(checker.getNonNullableType(esperado), checker.getNonNullableType(checker.getTypeAtLocation(valor)), 0);
    }
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) ligarExpressao(node.body);
    if (ts.isShorthandPropertyAssignment(node)) {
      const esperado = checker.getContextualType(node.name);
      if (esperado) ligar(checker.getNonNullableType(esperado), checker.getNonNullableType(checker.getTypeAtLocation(node.name)), 0);
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      for (const clausula of node.heritageClauses ?? []) for (const tipo of clausula.types) {
        const contrato = checker.getTypeAtLocation(tipo);
        for (const membro of node.members) {
          if (membro.name && (comCorpo(membro) || ts.isPropertyDeclaration(membro))) {
            for (const porta of propriedades(contrato, membro.name.getText())) entregar(porta, membro);
          }
        }
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const contexto = checker.getContextualType(node);
      if (contexto) for (const membro of node.properties) {
        if (ts.isSpreadAssignment(membro) || !membro.name) continue;
        const valores = ts.isPropertyAssignment(membro) ? alternativas(membro.initializer) : [membro];
        for (const porta of propriedades(contexto, membro.name.getText())) for (const valor of valores) entregar(porta, valor);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      for (const valor of alternativas(node.initializer)) entregar(checker.getSymbolAtLocation(node.name), valor);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      for (const valor of alternativas(node.right)) entregar(checker.getSymbolAtLocation(node.left.name), valor);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      chamadas.push(node);
      const declaracao = checker.getResolvedSignature(node)?.declaration;
      if (declaracao && ts.isFunctionLike(declaracao)) (node.arguments ?? []).forEach((argumento, indice) => {
        const parametro = declaracao.parameters[Math.min(indice, declaracao.parameters.length - 1)];
        if (!parametro || !ts.isParameter(parametro) || !ts.isIdentifier(parametro.name)) return;
        if (checker.getTypeAtLocation(parametro).getNonNullableType().getCallSignatures().length === 0) return;
        for (const valor of alternativas(argumento)) entregar(checker.getSymbolAtLocation(parametro.name), valor);
        // `constructor(private readonly enviar: Porta)`: a propriedade é outro símbolo.
        if (ts.isParameterPropertyDeclaration(parametro, parametro.parent)) {
          const classe = checker.getTypeAtLocation(parametro.parent.parent);
          for (const porta of propriedades(classe, parametro.name.text)) for (const valor of alternativas(argumento)) entregar(porta, valor);
        }
      });
    }
    ts.forEachChild(node, visitar);
  };
  for (const file of fontes) visitar(file);

  // 2. Da expressão chamada às funções com corpo que podem responder por ela.
  const resolvidos = new Map<ts.Symbol, Set<Funcao>>();
  const daRede = new Set<ts.Symbol>();
  const declaradoNaRede = (declaracao: ts.Declaration): boolean => {
    const arquivo = declaracao.getSourceFile().fileName.replaceAll('\\', '/');
    return PACOTES_DE_REDE.test(arquivo) || (MODULOS_DO_NODE.test(arquivo) && FUNCOES_DO_NODE.test((declaracao as ts.NamedDeclaration).name?.getText() ?? ''));
  };
  const daExpressao = (expr: ts.Node, vistos: Set<ts.Symbol>): Funcao[] => {
    if (comCorpo(expr)) return [expr];
    if (ts.isPropertyDeclaration(expr)) return expr.initializer ? alternativas(expr.initializer).flatMap((valor) => daExpressao(valor, vistos)) : [];
    if (ts.isShorthandPropertyAssignment(expr)) return doSimbolo(checker.getShorthandAssignmentValueSymbol(expr), vistos);
    if (ts.isIdentifier(expr)) return doSimbolo(checker.getSymbolAtLocation(expr), vistos);
    if (ts.isPropertyAccessExpression(expr)) return doSimbolo(checker.getSymbolAtLocation(expr.name), vistos);
    if (ts.isElementAccessExpression(expr)) return membros(expr.expression, vistos, expr.argumentExpression);
    if (ts.isCallExpression(expr)) {
      const chamado = simples(expr.expression);
      if (ts.isPropertyAccessExpression(chamado)) {
        // `this.enviar.bind(this)`
        if (CHAMAR_INDIRETO.test(chamado.name.text)) return daExpressao(chamado.expression, vistos);
        // `acoes.get(tipo)()`
        if (chamado.name.text === 'get' && checker.getTypeAtLocation(chamado.expression).symbol?.name.endsWith('Map')) return membros(chamado.expression, vistos);
      }
      // `fabrica()()`: o que ela devolve.
      if (checker.getTypeAtLocation(expr).getNonNullableType().getCallSignatures().length === 0) return [];
      return daExpressao(chamado, vistos).flatMap((funcao) => devolvidos(funcao).flatMap((valor) => daExpressao(valor, vistos)));
    }
    return [];
  };
  const devolvidos = (funcao: Funcao): ts.Expression[] => {
    if (!funcao.body) return [];
    if (!ts.isBlock(funcao.body)) return alternativas(funcao.body);
    const saida: ts.Expression[] = [];
    const andar = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) saida.push(...alternativas(node.expression));
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, andar);
    };
    ts.forEachChild(funcao.body, andar);
    return saida;
  };
  /** Os literais (objeto, lista, `new Map([...])`) que uma expressão pode ser. */
  const literais = (expr: ts.Node, nivel = 0): ts.Expression[] => {
    if (nivel > 4) return [];
    if (!ts.isExpression(expr)) return ts.isPropertyDeclaration(expr) && expr.initializer ? literais(expr.initializer, nivel + 1) : [];
    return alternativas(expr).flatMap((valor) => {
      if (ts.isObjectLiteralExpression(valor) || ts.isArrayLiteralExpression(valor)) return [valor];
      if (ts.isNewExpression(valor)) return (valor.arguments ?? []).flatMap((argumento) => literais(argumento, nivel + 1));
      // `Object.values(acoes)`, `Object.entries(acoes)`
      if (ts.isCallExpression(valor) && ts.isPropertyAccessExpression(valor.expression) && valor.expression.expression.getText() === 'Object') return valor.arguments.flatMap((argumento) => literais(argumento, nivel + 1));
      const simbolo = ts.isIdentifier(valor) || ts.isPropertyAccessExpression(valor) ? real(checker.getSymbolAtLocation(ts.isIdentifier(valor) ? valor : valor.name)) : undefined;
      return (simbolo?.declarations ?? []).flatMap((declaracao) => [...(entregues.get(declaracao) ?? []), ...(ts.isPropertyDeclaration(declaracao) ? [declaracao] : [])])
        .flatMap((node) => literais(node, nivel + 1));
    });
  };
  /** As funções guardadas num objeto, lista ou mapa; com a chave escrita no código, só a dela. */
  const membros = (expr: ts.Expression, vistos: Set<ts.Symbol>, chave?: ts.Expression): Funcao[] => {
    const tipo = checker.getNonNullableType(checker.getTypeAtLocation(expr));
    if (chave && ts.isStringLiteralLike(chave)) {
      const certos = propriedades(tipo, chave.text);
      if (certos.length > 0) return certos.flatMap((porta) => doSimbolo(porta, vistos));
    }
    const declarados = checker.getPropertiesOfType(tipo).filter((porta) => porta.declarations?.some((d) => !d.getSourceFile().isDeclarationFile));
    const valores = (node: ts.Expression): ts.Node[] => (ts.isObjectLiteralExpression(node)
      ? node.properties.flatMap((membro): ts.Node[] => (ts.isPropertyAssignment(membro) ? alternativas(membro.initializer) : ts.isSpreadAssignment(membro) ? literais(membro.expression).flatMap(valores) : [membro]))
      : ts.isArrayLiteralExpression(node) ? node.elements.flatMap((item): ts.Node[] => (ts.isSpreadElement(item) ? literais(item.expression).flatMap(valores) : alternativas(item).flatMap((valor) => (ts.isArrayLiteralExpression(valor) ? valores(valor) : [valor]))))
        : []);
    return [...declarados.flatMap((porta) => doSimbolo(porta, vistos)), ...literais(expr).flatMap(valores).flatMap((valor) => daExpressao(valor, vistos))];
  };
  /** A coleção de onde a variável sai: `for (const acao of acoes)`, `acoes.map((acao) => acao())`, também desestruturada em lista. */
  const colecaoDe = (declaracao: ts.Declaration | undefined): ts.Expression | undefined => {
    let base: ts.Node | undefined = declaracao;
    while (base && (ts.isBindingElement(base) || ts.isArrayBindingPattern(base))) base = base.parent;
    if (!base) return undefined;
    if (ts.isVariableDeclaration(base) && ts.isForOfStatement(base.parent.parent)) return base.parent.parent.expression;
    if (!ts.isParameter(base)) return undefined;
    const chamada = base.parent.parent;
    return ts.isCallExpression(chamada) && ts.isPropertyAccessExpression(chamada.expression) && PERCORRER.test(chamada.expression.name.text) ? chamada.expression.expression : undefined;
  };
  const doSimbolo = (simbolo: ts.Symbol | undefined, vistos = new Set<ts.Symbol>()): Funcao[] => {
    const symbol = real(simbolo);
    if (!symbol || vistos.has(symbol)) return [];
    // `const { enviar } = portas` ou `({ enviar }) =>`: vale a propriedade de onde saiu.
    const ligacao = symbol.valueDeclaration;
    if (ligacao && ts.isBindingElement(ligacao) && ts.isObjectBindingPattern(ligacao.parent)) {
      const chave = (ligacao.propertyName ?? ligacao.name).getText();
      vistos.add(symbol);
      return propriedades(checker.getTypeAtLocation(ligacao.parent), chave).flatMap((porta) => doSimbolo(porta, vistos));
    }
    const pronto = resolvidos.get(symbol);
    if (pronto) return [...pronto];
    vistos.add(symbol);
    const saida = new Set<Funcao>();
    const colecao = colecaoDe(ligacao);
    if (colecao) for (const funcao of membros(colecao, vistos)) saida.add(funcao);
    for (const declaracao of symbol.declarations ?? []) {
      if (comCorpo(declaracao)) saida.add(declaracao);
      if (ts.isPropertyAssignment(declaracao)) for (const valor of alternativas(declaracao.initializer)) for (const funcao of daExpressao(valor, vistos)) saida.add(funcao);
      if (ts.isPropertyDeclaration(declaracao) || ts.isShorthandPropertyAssignment(declaracao)) for (const funcao of daExpressao(declaracao, vistos)) saida.add(funcao);
      for (const node of entregues.get(declaracao) ?? []) for (const funcao of daExpressao(node, vistos)) saida.add(funcao);
      for (const origem of ligados.get(declaracao) ?? []) {
        for (const funcao of doSimbolo(origem, vistos)) saida.add(funcao);
        if (daRede.has(origem) || origem.declarations?.some(declaradoNaRede)) daRede.add(symbol);
      }
    }
    if (vistos.size === 1) resolvidos.set(symbol, saida);
    return [...saida];
  };

  // 3. Falar com a rede.
  const respostaHttp = (type: ts.Type): boolean => {
    const valor = checker.getAwaitedType(type) ?? type;
    if (valor === type || valor.isUnion() || !(valor.flags & ts.TypeFlags.Object)) return false;
    return Boolean(valor.getProperty('status') && (valor.getProperty('json') || valor.getProperty('text') || valor.getProperty('arrayBuffer')));
  };
  const falaComARede = (node: ts.CallLikeExpression): boolean => {
    const assinatura = checker.getResolvedSignature(node);
    if (!assinatura) return false;
    const arquivo = assinatura.declaration?.getSourceFile().fileName.replaceAll('\\', '/') ?? '';
    const devolve = checker.getReturnTypeOfSignature(assinatura);
    // Assinar endereço do armazenamento é conta local: não sai da máquina.
    if (arquivo.includes('/s3-request-presigner/')) return false;
    if (PACOTES_DE_REDE.test(arquivo)) return checker.getAwaitedType(devolve) !== devolve;
    if (assinatura.declaration && MODULOS_DO_NODE.test(arquivo)) return declaradoNaRede(assinatura.declaration as ts.Declaration);
    const chamado = ts.isCallExpression(node) ? checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression) : undefined;
    if (chamado) { doSimbolo(chamado); if (daRede.has(real(chamado)!)) return true; }
    return respostaHttp(devolve);
  };
  const nomeChamado = (node: ts.CallLikeExpression): string => {
    const expr = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression : undefined;
    return !expr ? '' : ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : '';
  };

  const nomes = new Map<ts.Node, string>();
  const nome = (node: ts.Node): string => {
    const pronto = nomes.get(node);
    if (pronto) return pronto;
    const partes: string[] = [];
    for (let atual: ts.Node | undefined = node; atual && !ts.isSourceFile(atual); atual = atual.parent) {
      if ((ts.isFunctionLike(atual) || ts.isClassLike(atual) || ts.isVariableDeclaration(atual) || ts.isPropertyAssignment(atual)) && atual.name) partes.unshift(atual.name.getText());
      else if (ts.isConstructorDeclaration(atual)) partes.unshift('constructor');
    }
    const texto = `${rel(node.getSourceFile())} > ${partes.join('.') || '(módulo)'}`;
    nomes.set(node, texto);
    return texto;
  };

  // Função guardada num objeto (`{ apagar: async () => ... }`) não roda ao montar o objeto: só conta quando alguém a chama pela porta.
  const guardada = (node: ts.Node): boolean => comCorpo(node) && ((ts.isPropertyAssignment(node.parent) && node.parent.initializer === node) || (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)));
  // 4. Funções chamadas por cada corpo. Retorno escrito dentro do corpo conta como parte dele.
  const semDono = new Set<string>();
  type Saida = { alvos: Funcao[]; rede: boolean; onde: ts.Node };
  const saidas = new Map<ts.Node, Saida[]>();
  const saidasDe = (corpo: ts.Node): Saida[] => {
    const pronto = saidas.get(corpo);
    if (pronto) return pronto;
    const lista: Saida[] = [];
    const andar = (node: ts.Node): void => {
      if (node !== corpo && guardada(node)) return;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const expr = simples(node.expression);
        const simbolo = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr);
        // Chamar o próprio parâmetro não abre caminho: quem chamou já conta o que entregou (escrito ali ou passado pelo nome).
        const parametro = simbolo?.valueDeclaration && ts.isParameter(simbolo.valueDeclaration) && ts.isIdentifier(expr) && !colecaoDe(simbolo.valueDeclaration);
        const indireta = ts.isPropertyAccessExpression(expr) && CHAMAR_INDIRETO.test(expr.name.text) ? expr.expression : undefined;
        const alvos = new Set(parametro ? [] : indireta ? daExpressao(simples(indireta), new Set()) : ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr) ? doSimbolo(simbolo) : daExpressao(expr, new Set()));
        if (!parametro && checker.getTypeAtLocation(expr).flags & ts.TypeFlags.Any) semDono.add(`${nome(node)} chama ${expr.getText().slice(0, 80)} (sem tipo)`);
        if (!parametro && alvos.size === 0 && ts.isCallExpression(node) && real(simbolo)?.declarations?.some((d) => !d.getSourceFile().isDeclarationFile)) semDono.add(`${nome(node)} chama ${expr.getText().slice(0, 80).replace(/\s+/gu, ' ')}`);
        if (ts.isNewExpression(node)) for (const declaracao of real(simbolo)?.declarations ?? []) {
          if (ts.isClassLike(declaracao)) for (const membro of declaracao.members) if (ts.isConstructorDeclaration(membro) && membro.body) alvos.add(membro);
        }
        // Função passada pelo nome: quem recebe pode chamar.
        for (const argumento of node.arguments ?? []) for (const valor of alternativas(argumento)) {
          if (!ts.isIdentifier(valor) && !ts.isPropertyAccessExpression(valor)) continue;
          if (checker.getTypeAtLocation(valor).getCallSignatures().length > 0) for (const funcao of daExpressao(valor, new Set())) alvos.add(funcao);
        }
        lista.push({ alvos: [...alvos], rede: falaComARede(node), onde: node });
      }
      ts.forEachChild(node, andar);
    };
    andar(corpo);
    saidas.set(corpo, lista);
    return lista;
  };

  // 5. Transações: o drizzle e, por ponto fixo, quem repassa o próprio parâmetro para dentro de uma.
  const abre = new Set<ts.Symbol>();
  const regioes = new Map<ts.Node, Regiao>();
  const dona = (node: ts.Node): Funcao | undefined => ts.findAncestor(node.parent, comCorpo) as Funcao | undefined;
  const drizzle = (node: ts.CallExpression): boolean => {
    const arquivo = checker.getResolvedSignature(node)?.declaration?.getSourceFile().fileName ?? '';
    return arquivo.includes('drizzle-orm') && nomeChamado(node) === 'transaction';
  };
  const naMao = new Set<ts.Node>();
  const marcarParametros = (corpo: ts.Node): boolean => {
    let novo = false;
    const andar = (node: ts.Node): void => {
      const usado = ts.isCallExpression(node) ? [node.expression, ...node.arguments] : [];
      for (const expr of usado) if (ts.isIdentifier(expr)) {
        const symbol = checker.getSymbolAtLocation(expr);
        const parametro = symbol?.valueDeclaration;
        if (!symbol || !parametro || !ts.isParameter(parametro) || abre.has(symbol) || checker.getTypeAtLocation(expr).getCallSignatures().length === 0) continue;
        // O parâmetro de quem roda DENTRO é a transação; o de fora, ou o da função que a abriu na mão, é trabalho entregue por quem chamou.
        if (ts.findAncestor(parametro, (pai) => pai === corpo) && !(naMao.has(corpo) && parametro.parent === corpo)) continue;
        abre.add(symbol);
        novo = true;
      }
      ts.forEachChild(node, andar);
    };
    andar(corpo);
    return novo;
  };
  const registrar = (argumento: ts.Expression, onde: ts.Node): boolean => {
    let novo = false;
    for (const valor of alternativas(argumento)) {
      if (ts.isIdentifier(valor)) {
        const symbol = checker.getSymbolAtLocation(valor);
        if (symbol?.valueDeclaration && ts.isParameter(symbol.valueDeclaration)) {
          if (!abre.has(symbol)) { abre.add(symbol); novo = true; }
          continue;
        }
      }
      for (const funcao of daExpressao(valor, new Set())) if (funcao.body && !regioes.has(funcao)) {
        regioes.set(funcao, { corpo: funcao, dona: dona(onde), onde });
        novo = true;
      }
    }
    return novo;
  };
  /** O texto de um comando: escrito ali, numa constante, em `{ text }` ou no começo de um modelo. */
  const textos = (expr: ts.Expression, nivel = 0): string[] => (nivel > 3 ? [] : alternativas(expr).flatMap((valor) => {
    if (ts.isStringLiteralLike(valor)) return [valor.text];
    if (ts.isTemplateExpression(valor)) return valor.head.text.trim() ? [valor.head.text] : textos(valor.templateSpans[0]!.expression, nivel + 1);
    if (ts.isTaggedTemplateExpression(valor)) return textos(valor.template, nivel + 1);
    if (ts.isObjectLiteralExpression(valor)) return valor.properties.flatMap((membro) => (ts.isPropertyAssignment(membro) && membro.name.getText() === 'text' ? textos(membro.initializer, nivel + 1) : []));
    const simbolo = ts.isIdentifier(valor) ? real(checker.getSymbolAtLocation(valor)) : ts.isPropertyAccessExpression(valor) ? checker.getSymbolAtLocation(valor.name) : undefined;
    return (simbolo?.declarations ?? []).flatMap((d) => ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer ? textos(d.initializer, nivel + 1) : []));
  }));
  // `client.query('BEGIN')` na mão: a função inteira conta como transação, com o que ela chama e os retornos que recebe.
  for (const node of chamadas) {
    const texto = ts.isCallExpression(node) && /^(?:query|execute)$/u.test(nomeChamado(node)) ? node.arguments[0] : undefined;
    const funcao = texto && textos(texto).some((valor) => /^\s*(?:BEGIN|START TRANSACTION)\b/iu.test(valor)) ? dona(node) : undefined;
    if (!funcao) continue;
    naMao.add(funcao);
    if (!regioes.has(funcao)) regioes.set(funcao, { corpo: funcao, dona: funcao, onde: node });
  }
  for (let mudou = true; mudou;) {
    mudou = false;
    for (const node of chamadas) {
      if (!ts.isCallExpression(node)) continue;
      if (drizzle(node)) { if (node.arguments[0] && registrar(node.arguments[0], node)) mudou = true; continue; }
      const declaracao = checker.getResolvedSignature(node)?.declaration;
      if (!declaracao || !ts.isFunctionLike(declaracao)) continue;
      const corpos = comCorpo(declaracao) ? [declaracao] : doSimbolo(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression));
      for (const corpo of corpos) node.arguments.forEach((argumento, indice) => {
        const parametro = corpo.parameters[indice];
        const symbol = parametro && ts.isIdentifier(parametro.name) ? checker.getSymbolAtLocation(parametro.name) : undefined;
        if (symbol && abre.has(symbol) && registrar(argumento, node)) mudou = true;
      });
    }
    for (const regiao of regioes.values()) if (marcarParametros(regiao.corpo)) mudou = true;
  }

  const todosQueFalam = new Set<string>();
  for (const node of chamadas) if (falaComARede(node)) todosQueFalam.add(nome(dona(node) ?? node));
  // 6. Busca em largura de cada transação até a rede.
  const achados = new Map<string, ChamadaNaTransacao>();
  const quemFala = new Set<string>();
  for (const regiao of regioes.values()) {
    const origem = nome(regiao.dona ?? regiao.corpo);
    if (opcoes.arquivos && !opcoes.arquivos.test(origem)) continue;
    const anterior = new Map<ts.Node, ts.Node | null>([[regiao.corpo, null]]);
    const fila: ts.Node[] = [regiao.corpo];
    while (fila.length) {
      const atual = fila.shift()!;
      for (const saida of saidasDe(atual)) {
        if (saida.rede) {
          const destino = nome(atual);
          quemFala.add(destino);
          const caminho: string[] = [];
          for (let passo: ts.Node | null | undefined = atual; passo; passo = anterior.get(passo)) caminho.unshift(nome(passo));
          const chave = `${origem} => ${destino}`;
          if (!achados.has(chave)) achados.set(chave, { origem, destino, caminho });
        }
        for (const alvo of saida.alvos) if (!anterior.has(alvo) && (guardada(alvo) || !ts.findAncestor(alvo, (pai) => pai === atual))) {
          anterior.set(alvo, atual);
          fila.push(alvo);
        }
      }
    }
  }
  return { achados: [...achados.values()].sort((a, b) => a.origem.localeCompare(b.origem) || a.destino.localeCompare(b.destino)), transacoes: regioes.size, quemFalaComARede: [...todosQueFalam].sort(), semDono: [...semDono].sort() };
}
