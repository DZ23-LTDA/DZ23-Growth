import { useShellMenu } from "@/components/layout/useShellMenu";
import { useMenuPins } from "@/features/modules/menu-pins";

/**
 * Configurações > Menu: a empresa escolhe quais itens fora do ramo ficam no menu principal
 * (decisão da dona, 08/12/2026). Os itens do ramo já estão no principal e não saem daqui; os demais
 * ficam em "Mais" até serem fixados. Nada é escondido: o item continua acessível pelo "Mais", pela
 * busca e por link, e a permissão do servidor continua decidindo quem abre cada tela.
 *
 * A escolha vale por empresa, guardada neste navegador por enquanto (pendência de backend em
 * evidencias/F03/MENU-RAMO/juncoes.md).
 */
export function ModulesSettings() {
  const menu = useShellMenu();
  const { pinned, pin, unpin } = useMenuPins();
  const fixaveis = [...menu.more, ...menu.main.filter((item) => pinned.has(item.entry.id))];
  const doRamo = menu.main.filter((item) => !pinned.has(item.entry.id));

  return (
    <section aria-labelledby="menu-config-titulo" className="space-y-4">
      <div>
        <h2 id="menu-config-titulo" className="text-lg font-semibold">
          Menu principal
        </h2>
        <p className="text-sm text-muted-foreground">
          O menu mostra o que o seu ramo usa. O resto fica em &quot;Mais&quot;. Marque o que você quer ver sempre no menu
          principal. Nada é bloqueado: o item continua acessível em &quot;Mais&quot; e pela busca.
        </p>
      </div>

      {fixaveis.length > 0 ? (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Itens fora do seu ramo</legend>
          {fixaveis.map(({ entry }) => {
            const id = `menu-fixar-${entry.id}`;
            const marcado = pinned.has(entry.id);
            return (
              <div key={entry.id} className="flex min-h-10 items-center gap-3">
                <input
                  id={id}
                  type="checkbox"
                  checked={marcado}
                  onChange={() => (marcado ? unpin(entry.id) : pin(entry.id))}
                  className="h-4 w-4"
                />
                <label htmlFor={id} className="text-sm">
                  Mostrar {entry.label} no menu principal
                </label>
              </div>
            );
          })}
        </fieldset>
      ) : (
        <p className="text-sm text-muted-foreground">Todos os itens que você pode ver já estão no menu principal.</p>
      )}

      <div>
        <h3 className="text-sm font-medium">Já no menu do seu ramo</h3>
        <ul className="mt-1 flex flex-wrap gap-2 text-sm text-muted-foreground">
          {doRamo.map(({ entry }) => (
            <li key={entry.id} className="rounded-full border px-2 py-0.5">
              {entry.label}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
