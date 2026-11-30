# budget-quotidien

Mod Claude Code qui découpe la limite hebdomadaire de l'abonnement (fenêtre `seven_day`) en budgets quotidiens,
affiche où tu en es au-dessus du prompt et bloque les prompts une fois le budget du jour atteint.
Fonctionne dans le CLI et dans l'onglet Code de Claude Desktop.

## Installation

Il faut Claude Code **v2.1.287 ou plus récent** (`claude --version`) et un abonnement Claude (Pro/Max/Team) :
avec une clé API il n'y a pas de limite hebdomadaire, le mod affiche alors « usage inconnu » et ne bloque rien.

**Dans une session Claude Code (terminal)** :

```
/plugin install budget-quotidien --marketplace CreatibOfficiel/claude-budget-quotidien
```

Réponds `y` pour ajouter la marketplace, puis choisis la portée (user, pour toutes tes sessions).

**Depuis un shell** :

```bash
claude plugin install budget-quotidien --marketplace CreatibOfficiel/claude-budget-quotidien
```

**Dans Claude Desktop** (où `/plugin` n'est pas disponible) : clique sur **+** à côté de la zone de saisie, puis
**Plugins**, **Add marketplace** avec `CreatibOfficiel/claude-budget-quotidien`, puis **Add plugin**.
Un mod installé depuis le terminal au niveau user est aussi chargé par les sessions de l'onglet Code de Desktop.

Le mod est actif dès la session suivante : une ligne `Dispo aujourd'hui X % · Semaine Y % / plafond Z % · reset …` apparaît
au-dessus du prompt, `/budget` affiche le détail et `/budget help` l'aide complète.

### Pour le modifier depuis un clone local

```bash
git clone https://github.com/CreatibOfficiel/claude-budget-quotidien.git
claude --plugin-dir ./claude-budget-quotidien
```

Ou, pour que le CLI et Desktop le chargent toujours, dans `~/.claude/settings.json` :

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/chemin/vers/claude-budget-quotidien" } }
```

## Fonctionnement

- **Rythme linéaire** : chaque jour compté ajoute sa part de la semaine, (100 − réserve) / jours comptés, à un
  plafond cumulé. Avec 5 jours ouvrés, le plafond est de 20 % le lundi soir, 40 % le mardi soir, 60 % le mercredi
  soir… Ce qui n'est pas utilisé un jour reste disponible les jours suivants.
- **Plusieurs PC sur le même compte** : Claude ne donne que le % de la semaine à l'instant, sans historique. Le
  plafond ne dépend donc que de ce % et de la date, jamais d'un point de départ mesuré sur le PC : ton ordi perso
  et ton ordi pro voient le même plafond et le même disponible, même si tu changes de machine dans la journée.
  Seul le dépannage `/budget +N` reste propre au PC.
- Les jours commencent à l'heure du reset hebdomadaire. Le mod lit l'heure exacte (`resetsAt`) renvoyée par Claude ;
  si elle manque, le dernier reset connu, reporté de semaine en semaine ; à défaut, le prochain **mardi 21h00, heure
  de Paris**.
- **Reset déplacé** : si `resetsAt` change en cours de semaine sans remise à zéro de l'usage, le mod le suit tout seul
  (toast « Reset hebdo déplacé ») et recalcule le plafond sur la nouvelle date. Si le pourcentage baisse ou si
  l'ancien reset est passé, c'est une nouvelle semaine.
- **Week-end hors budget** : quand le reset tombe le dimanche soir, seuls les 5 jours ouvrés comptent ; samedi et
  dimanche ne sont pas plafonnés. Le dernier jour compté, plus de plafond non plus : la réserve est rendue.
- Une fois le plafond atteint, les prompts sont refusés avec le plafond et l'heure de déblocage. Les commandes `/…`
  passent toujours. En début de session, sans mesure fraîche, le blocage s'appuie sur la dernière mesure enregistrée
  pour la période en cours. Si le mod plante, le prompt passe.
- Toast quand il reste moins de 20 % d'une part de jour, puis au plafond ; la ligne au-dessus du prompt passe en
  rouge.

## Commandes

| Commande | Effet |
| --- | --- |
| `/budget` | Détail : plafond du jour, disponible, jour compté, réserve |
| `/budget help` | Aide dans Claude Code : toutes les commandes, le fonctionnement et tes réglages en cours (aussi `/budget aide` ou `/budget ?`) |
| `/budget +N` | Monte le plafond du jour de N points, pris d'abord dans la réserve, le surplus emprunté sur les jours suivants |
| `/budget off` / `/budget on` | Désactive / réactive le blocage (l'affichage reste) |
| `/codex <tâche>` | Confie la tâche à [Codex CLI](https://github.com/openai/codex) en arrière-plan, sans token Claude |
| `/codex last` / `/codex stop` | Réaffiche le dernier résultat Codex / arrête la tâche en cours |

`/codex` lance `codex exec -s workspace-write --approve-for-me` dans le dossier de la session : Codex n'écrit que
dans le projet et valide lui-même ses demandes d'autorisation. Il faut Codex CLI installé et connecté. Un toast prévient
à la fin, et le résultat s'ajoute à la conversation comme note que Claude ne lit pas.

## Réglages

Dans la ligne du mod de `/config`, ou dans `~/.claude/settings.json` sous `pluginConfigs` :

| Réglage | Défaut | Effet |
| --- | --- | --- |
| `reserve` | `0` | Points (%) mis de côté chaque semaine comme cagnotte pour `/budget +N` ; ce qui reste est rendu le dernier jour |
| `interrompre_tour` | `false` | Arrête le tour en cours dès que le budget du jour est dépassé pendant qu'il tourne |
| `exclure_weekend` | `true` | Quand le reset tombe le dimanche soir, budget réparti sur les jours ouvrés, week-end non plafonné |

```json
{ "pluginConfigs": { "budget-quotidien@claude-budget-quotidien": { "options": { "reserve": 5 } } } }
```

(Chargé avec `--plugin-dir` ou `CLAUDE_CODE_PLUGIN_DIRS`, la clé est `budget-quotidien@inline`.)

## Tests

```bash
claude plugin validate .
claude plugin test .
```

## Licence

MIT
