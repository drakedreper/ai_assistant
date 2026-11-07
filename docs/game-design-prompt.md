# Project Outlander: Game Design and Unity Build Prompt

> **Working title:** *Project Outlander*. Rename it whenever you like.
> **Genre:** Single-player 3D third-person exploration, mining, crafting and automation game.
> **Engine:** Unity 6 LTS, Universal Render Pipeline (URP), built and driven with the Unity CLI (`unity`).
>
> This is a cleaned-up, structured version of the original design notes
> ([`original-prompt.md`](original-prompt.md)). The meaning is unchanged. Values marked
> **(default)** are placeholder numbers or names added so the game can be built and tuned.
> They are not new design decisions. Unclear points are listed in
> [§17 Open questions](#17-open-questions-and-assumptions), each with the assumption used for now.

---

## 0. Instructions for the build agent

You are building this game in Unity with the **Unity CLI**. Follow these rules:

1. **Work milestone by milestone** ([§15](#15-build-milestones-and-acceptance-criteria)). Don't start
   a milestone until the previous one meets its acceptance criteria.
2. **Drive the live Editor.** Run `unity status` before editing scenes, prefabs or assets. Create
   GameObjects, components and references with `unity command …` / `unity command script eval`
   against the running Editor. **Never hand-edit `.unity`, `.prefab` or `.asset` YAML** while an
   Editor is reachable.
3. **Verify in Play mode** after each milestone. Enter Play mode, confirm the game is actually
   running (not frozen on frame 1), check the acceptance criteria, read the Console, and fix
   every error and warning you introduced.
4. **Keep it data-driven.** All tuning values (rates, costs, timers, weights) live in
   ScriptableObjects ([§14](#14-technical-specification-unity)), never hard-coded.
5. **One `MonoBehaviour` per `.cs` file**, with the file named after the class. Player builds crash otherwise.
6. **Placeholder art first.** Greybox with ProBuilder on the modular grid in [§12](#12-art-direction).
   Never copy or recreate meshes from the reference asset pack. Use the pack's assets only if the
   user has imported their own licensed copy.
7. **Don't invent features** beyond this document. When something is unclear, use the assumption in
   [§17](#17-open-questions-and-assumptions), note it in the commit message, and carry on.
8. **Commit after each milestone** with a message naming the milestone.

---

## 1. Concept summary

You are a small exploration robot (the **Protobot**) delivered to an alien planet by a compact
rocket pod. You sample the ground to find **molecules**, mine them, and recombine them into
components. With those you build machines, robots and a modular base. Early on each planet you
**ascend**: you build a capsule that incubates a **humanoid robot body**. You then automate the
planet step by step, and finally build a **new rocket** loaded with a starter kit and a
**Droid Outlander** worker droid to send on to the next planet.

Each planet has **one defining characteristic**: Earth-like (easy), Mars-like (dust), Volcanic or Ice.

---

## 2. Core gameplay loop

```
Land → deploy stations → SAMPLE ground → find molecules → place MINING DIGGER
  → COLLECT extracts → DEPOSIT at base → CRAFT components → BUILD machines/bots/base
  → AUTOMATE (teach bots their routines) → expand outward (rarer materials further out)
  → ASCEND early (capsule → humanoid) → … → BUILD ROCKET + DROID OUTLANDER → LAUNCH to next planet
```

Throughout:
- **Manage battery.** It drains slowly, so you have to recharge, but not often.
- **Survive the planet's hazard** by getting under shelter in time and repairing damage afterwards.
- **Collect relics** and ship them to **NeumannCorp** for **NeuCoin**.

---

## 3. Landing and starting base

- The rocket pod lands at the planet's start point. On landing it deploys **only two stations**:
  - **Sampling/Mining Station** on the rocket's **left**. It also has the **Mining Deposit
    Station** where collected extracts are delivered.
  - **Crafting Station** on the rocket's **right**.
- The Sampling/Mining Station **immediately starts a small mining operation on the spot**, so the
  player gets their first materials. **(default:** it mines the nearest starter-zone Basic deposit
  at a slow rate into its own storage.)
- The **rocket interior** is the Protobot's base camp ([§11](#11-rocket-and-launching-to-the-next-planet)):
  a charging dock, an info screen, and shelter from hazards.

---

## 4. Energy

| Element | Function |
|---|---|
| **Robot battery** | Drains while the robot moves, samples, mines and carries. The player has to recharge, **but not often**. **(default:** about 10–12 min of active play from full to empty, idle drain about 10% of active, and a low-battery warning at 20%.) At 0% the robot drops to crawl speed and can't use tools until it reaches a charger. |
| **Charging dock** | In the rocket interior, and later the capsule's charging bed. It recharges the robot from the base's **main battery**. |
| **Solar Panel** | Buildable. Charges the **main base battery**, which in turn charges the robot and the bots. |
| **Battery Pack** | Buildable. Stores energy, which adds main-battery capacity for nights and storms. |
| **Cables** | Connect solar panels, battery packs, chargers and modules into one power network. Visible, and placed with splines. |

Planet modifiers: **Ice** planets drain the battery faster **(default ×1.5)**.

---

## 5. Planets

Every planet has **exactly one** defining characteristic. Hostile aliens are a **separate per-planet
flag** (see Security Dog, [§9](#9-machines-and-bots)).

| Planet type | Characteristic | Effects | Player response |
|---|---|---|---|
| **Earth-like** | Easy planet, **no extras** | None | Tutorial/first planet |
| **Mars-like** | **Dust storms** | Periodic dust storms damage anything exposed and **cause more repairs to be needed** (extra wear on structures and the robot); reduced visibility | **Go inside** (rocket, capsule or enclosed base module) before the storm hits; repair afterwards |
| **Volcanic** | **Eruptions and toxic gas** | Eruptions throw debris that **damages objects** (structures, machines, bots) in impact zones; gas clouds hurt anything exposed | **Seek cover** when an eruption or gas warning sounds; repair damaged objects |
| **Ice** | **Slippery and frozen** | Slippery movement (low friction, slower stopping); **mining is hard at first** because of the ice (slow mining until you craft a drill upgrade or heater **(default)**); **battery drains faster**; **regular ice storms** | Plan routes, upgrade the drill, keep chargers close, **seek cover** during ice storms |

**Hazard timing (default):** a warning (HUD alert, sound, sky change) 30–45 s before the event;
events last 60–120 s; one every 6–10 min. Ice storms come at a regular, predictable interval.

**Shelter:** any enclosed volume tagged as shelter counts: the rocket interior, the capsule interior,
and enclosed base modules. Automated bots return to the nearest dock or shelter during hazards
**(default)**.

**Durability and repair:** structures, machines, bots and the robot have durability. Hazards reduce
it. Repairing costs materials. At 0 an object is disabled (not destroyed) until it is repaired **(default)**.

---

## 6. Materials (molecules)

Materials are **molecules** found in the ground. They can be **recombined** into whatever the player
needs. Rarity is loosely inspired by the periodic table and real chemistry, but **realism isn't the goal**.

There are three classes:

| Class | Description | Example molecules (default, placeholder list) |
|---|---|---|
| **Basic** | Common building materials | Fe (Iron), Si (Silicon), C (Carbon), Al (Aluminium), H₂O (Water ice), SiO₂ (Silica) |
| **Distinct** | Less common, needed for electronics and machinery | Cu (Copper), Ti (Titanium), Li (Lithium), Ni (Nickel), S (Sulfur), CH₄ (Methane) |
| **Rare** | Scarce, high value, often nuclear | U (Uranium), Th (Thorium), Pt (Platinum), He-3 (Helium-3), Ir (Iridium) |

Planet types may shift the weights (more H₂O on Ice, more S on Volcanic) **(default)**.

---

## 7. Resource distribution around the rocket

- The area around the rocket is divided into **segments**: concentric **rings**, each split into
  angular **sectors**.
- Materials are **randomly distributed** across the segments. Generation is seeded per planet so
  results can be reproduced.
- **The further from the rocket, the higher the chance of rarer materials.**
- Deposits are **hidden** until sampled. Sampling reveals the molecule and its richness.

**Default ring table (tunable via ScriptableObject):**

| Ring | Distance from rocket | Sectors | Basic | Distinct | Rare |
|---|---|---|---|---|---|
| 0 (starter) | 0–30 m | 6 | 100% | 0% | 0% |
| 1 | 30–80 m | 8 | 80% | 20% | 0% |
| 2 | 80–160 m | 12 | 50% | 40% | 10% |
| 3 | 160–300 m | 16 | 30% | 45% | 25% |

Each sector rolls 0–2 deposits **(default)**. A debug gizmo draws rings, sectors and deposits in the Scene view.

---

## 8. Sampling, mining and hauling

1. **Sample**: use the sampling tool on the ground to reveal the molecule(s) in that area.
2. **Place a Mining Digger** on a sampled deposit. It extracts material into an internal buffer
   **(default:** buffer capacity 50 units, mining stops when full).
3. **Collect** the extracts from the Digger. The robot has a carry limit **(default:** 30 units).
4. **Deliver** them to base and put them in the **Mining Deposit Station**. They then go into base
   storage and become available for crafting.

Automation later replaces steps 1 and 3–4: the **Sentinel Bot** samples, and the **Carry-Tanker Bot**
collects and delivers.

---

## 9. Machines and bots

| Name | Role | Notes |
|---|---|---|
| **Mining Digger** | Placed on a deposit, gathers material into its buffer | Has to be emptied by the player or a Carry-Tanker |
| **Sentinel Bot** | Explores areas of the region and **automates sampling** | Reveals deposits in its assigned area |
| **Carry-Tanker Bot** (mining bot) | **Automates mining logistics**: collects from Diggers and **delivers to base** | Uses teach-by-demonstration (below) |
| **Solar Panel** | Charges the main base battery, which charges the robot and bots | Static structure |
| **Battery Pack** | Stores energy | Static structure |
| **Security Dog** | Protects the base and bots. **Only needed on planets where aliens are hostile** | Uses teach-by-demonstration for its patrol route |

### Teach-by-demonstration (bot routines)

When you unlock a bot, **you play as that bot** to teach it the routine it has to do:

1. **Possess** the bot (the camera and controls switch to it).
2. **Perform the routine** while the game records it: waypoints plus actions (for example
   *pick up at Digger A → travel → drop at Deposit Station*, or a patrol loop).
3. Once one full loop is completed and validated, the routine is **saved**.
4. **Switch the bot to Auto.** It repeats the routine on its own using NavMesh pathfinding.
   It goes to a charger when its battery is low and takes shelter during hazards **(default)**.
5. Routines can be re-taught or edited later.

---

## 10. Ascension (Protobot → Humanoid)

- Ascension happens **early on a planet, at the start of exploring it, not late game**.
- Ascension **doesn't automatically unlock everything or automate the planet**. Each automation
  piece still has to be unlocked separately.
- **Requirement:** build the **Capsule** first.
  - **Phase 1, incubator:** the capsule grows/assembles the **humanoid robot body**.
  - **Phase 2, home:** after ascension the capsule becomes the humanoid's **mini house/base**, with:
    - a small **capsule bed** for charging
    - an **info screen** (planet status, storage, crafting unlocks, bot routines, NeumannCorp shop)
    - a small **rest area**
- The capsule has a **walkable interior** that the player can enter.
- Style: see [§12](#12-art-direction).

---

## 11. Rocket and launching to the next planet

- After ascending, the next goal is to **rebuild a rocket** and **build a new robot** to send to the
  next planet.
- The rocket's payload has to include:
  1. a **Sampling/Mining Station**
  2. a **Crafting Station**
  3. a **worker droid**: the **Droid Outlander**
- The rocket is **smaller** than the large rockets in the reference style. It has a **walkable
  interior** that serves as the **Protobot's base camp**: a **charging dock**, an **info screen**,
  and **shelter** during hazards. This is the same rocket design the player lands in at the start
  of every planet.
- Launching ends the current planet and starts the next one, where the Droid Outlander takes the
  Protobot role ([§17](#17-open-questions-and-assumptions)).

---

## 12. Art direction

**Style reference:** the Unity Asset Store package *Mars Mission Pack*:
<https://assetstore.unity.com/packages/3d/environments/sci-fi/mars-mission-pack-238177>

- Use it as a **style reference** for the **capsule**, the **modular base parts** and the **rocket**
  (the rocket must be **smaller** than the pack's).
- Every structure the player can enter (capsule, rocket, enclosed base modules) needs a **walkable
  interior**.
- **Licensing:** the pack is a paid Asset Store package. The CLI can't buy or download it. If the
  user owns it, they import it in the Editor (**Window → Package Manager → My Assets**), and then
  the agent may use those assets. Until then, build **ProBuilder greybox** stand-ins that follow the
  modular grid below, so pack meshes can be swapped in later.

### Modular base kit

| Part | Purpose |
|---|---|
| **Bridge / corridor** | Walkable connecting tube between modules |
| **Connector / junction** | Straight, L, T and X junction pieces with docking ports |
| **Capsule module** | Habitat (the ascension capsule uses this family) |
| **Battery module** | Battery Pack housing |
| **Satcom** | Antenna dish: comms with NeumannCorp (relic shipping, shop) **(default)** |
| **Boxes / crates** | Storage containers |
| **Cables** | Power links between modules, panels and batteries (spline-based) |

**Modular grid (default):** a 4 m snap grid with one standard docking port (about 2.2 m tall × 1.6 m
wide doorway) on every module, so any port connects to any port. Adjust the grid once real meshes
are imported.

---

## 13. Relics and NeuCoin

- Each planet hides **rare relics**: objects from lost civilizations **(default:** 5 per planet,
  biased toward outer rings).
- Relics can be **shipped to NeumannCorp** for a reward **(default:** shipped from the Satcom
  terminal).
- The reward is **NeuCoin**, an in-game currency used to **buy in-game items** from NeumannCorp
  **(default** shop examples: tool upgrades, blueprints, battery packs, cosmetic skins).

---

## 14. Technical specification (Unity)

### Engine and packages

- **Unity 6 LTS**, **URP** (template `com.unity.template.urp-blank`), 3D.
- **Platform (default):** PC standalone (Windows/macOS), keyboard and mouse plus gamepad.
- Packages:
  - `com.unity.pipeline` (needed for CLI control)
  - Input System
  - Cinemachine (third-person camera)
  - AI Navigation (NavMesh for bots)
  - ProBuilder (greybox)
  - Splines (cables)
  - UI Toolkit (HUD and menus, built into Unity 6)
- Verify exact package IDs and versions before adding them (`unity command --query package`).

### Folder structure

```
Assets/_Project/
  Scripts/  Core/ Player/ Energy/ Resources/ Mining/ Crafting/ Building/
            Bots/ Hazards/ Durability/ Economy/ Planets/ Progression/ UI/ Save/
  Data/     Molecules/ Components/ Recipes/ Buildables/ Planets/ Hazards/
            Relics/ Bots/ ShopItems/
  Prefabs/  Base/ Stations/ Bots/ Rocket/ Capsule/ Props/ Hazards/
  Scenes/   Bootstrap.unity  MainMenu.unity  Planet.unity
  Art/  Materials/  Audio/
```

There is one `Planet` scene, configured at load time by a `PlanetDefinition`. There is no separate scene per planet.

### Data (ScriptableObjects)

| Asset | Key fields |
|---|---|
| `MoleculeDefinition` | id, symbol, display name, class (Basic/Distinct/Rare), color, value |
| `ComponentDefinition` | id, name, tier (Basic/Distinct/Rare), icon |
| `RecipeDefinition` | inputs (molecules/components plus amounts), output, craft time, station, unlock requirement |
| `BuildableDefinition` | prefab, cost, category, snap rules, durability, power use/production |
| `PlanetDefinition` | type, seed, ring table, molecule weights, hazard list, battery drain ×, ground friction, ground hardness, hostile aliens flag, relic count |
| `HazardDefinition` | type, warning time, duration, interval range, damage/s to exposed objects, visual/audio FX |
| `BotDefinition` | prefab, speed, battery capacity, carry capacity, allowed routine actions |
| `RelicDefinition` | name, lore text, NeuCoin value, model |
| `ShopItemDefinition` | item, NeuCoin price, unlock requirement |

### Core systems

`Battery` · `PowerNetwork` · `ResourceFieldGenerator` · `SamplingTool` · `MiningDigger` ·
`CarryInventory` · `BaseStorage` / `DepositStation` · `CraftingStation` · `BuildSystem`
(placement and port snapping) · `Damageable` / `RepairSystem` · `HazardDirector` +
`ShelterVolume` · `RoutineRecorder` + `BotController` (NavMeshAgent) · `ProgressionSystem`
(unlocks) · `NeuCoinWallet` / `Shop` / `RelicShipping` · `SaveSystem` (JSON) ·
`PlayerController` (third-person; Protobot and Humanoid variants; slippery-ground support).

### Progression and crafting tiers (default costs)

Basic, Distinct and Rare **components** mirror the three molecule classes and gate progression.

| Unlock | Requires |
|---|---|
| Mining Digger | Basic components |
| Solar Panel, cables, bridge/connectors, crates | Basic components |
| Battery Pack, Satcom | Basic + Distinct |
| **Capsule (ascension)** | Basic + Distinct. **No Rare**, so ascension comes early |
| Sentinel Bot | Basic + Distinct |
| Carry-Tanker Bot | Distinct |
| Security Dog | Distinct + 1 Rare |
| Ice drill upgrade / heater | Distinct |
| **Rocket + payload** (stations kit, Droid Outlander) | Basic + Distinct + **Rare** |

**Default order on a planet:** land → starter mining → Mining Digger → Solar/Battery → **Capsule &
ascension** → Sentinel → Carry-Tanker → (Security Dog if aliens are hostile) → Rocket + Droid
Outlander → launch.

---

## 15. Build milestones and acceptance criteria

| # | Milestone | Done when |
|---|---|---|
| **M0** | Project setup | URP project opens, Pipeline package connected (`unity status` reports ready), packages installed, folder structure created, no Console errors |
| **M1** | Landing and movement (Earth-like) | Protobot walks and jumps on terrain with a third-person camera; rocket is present and deploys the Sampling/Mining Station (left) and Crafting Station (right) with a simple animation; rocket interior is walkable; battery drains and recharges at the dock |
| **M2** | Resource field | Rings, sectors and deposits generate from a seed (gizmos visible); the sampling tool reveals a deposit's molecule; the starter station mines into its storage |
| **M3** | Mining loop | Player crafts and places a Mining Digger on a sampled deposit; the buffer fills; the player collects up to the carry limit and deposits at the Deposit Station; base storage increases |
| **M4** | Crafting and HUD | Recipes for all three tiers craft at the Crafting Station; HUD shows battery, carried items and storage; the info screen works |
| **M5** | Energy | Solar Panels and Battery Packs connected by cables charge the main battery, which powers the charging dock |
| **M6** | Modular base | Build mode places bridges, connectors, capsule module, battery module, satcom, crates and cables with port snapping; enclosed modules count as shelter |
| **M7** | Ascension | Capsule is built, incubates, and the player becomes the Humanoid; the capsule interior has a charging bed, info screen and rest area; nothing else unlocks automatically |
| **M8** | Bots and teach mode | Sentinel, Carry-Tanker and Security Dog can be possessed, taught a routine, and set to Auto; they recharge on their own |
| **M9** | Hazards and planet types | Durability and repair work; Mars-like, Volcanic and Ice planets play with their hazards, warnings and shelter rules; Ice friction, mining penalty and drain multiplier apply; the hostile-alien flag spawns basic aliens |
| **M10** | Relics and NeuCoin | Relics can be found, shipped via Satcom for NeuCoin, and spent in the shop |
| **M11** | Rocket and launch | Rocket and payload are crafted and packed; launch loads the next planet with the Droid Outlander as the player |
| **M12** | Save/load and polish | Full save/load of planet state; main menu; audio and visual feedback pass |

---

## 16. Unity CLI setup

```bash
unity --version
```

```bash
unity auth status --format json
```

```bash
unity license status --format json
```

```bash
unity install lts --yes --accept-eula
```

```bash
unity projects create "ProjectOutlander" --path ~/UnityProjects --editor-version lts --template com.unity.template.urp-blank
```

```bash
unity pipeline install --project-path ~/UnityProjects/ProjectOutlander
```

```bash
unity open ~/UnityProjects/ProjectOutlander
```

```bash
unity status --until-ready --project-path ~/UnityProjects/ProjectOutlander --format json
```

Then add the packages from [§14](#14-technical-specification-unity) through the Editor's Pipeline
commands (find them with `unity command --query package`) and start **M1**. For source control,
use Git with **Git LFS** (asset-heavy) or Unity Version Control.

---

## 17. Open questions and assumptions

| # | Question | Assumption used for now |
|---|---|---|
| 1 | The original notes repeat "play as the bot to teach its routine" under **Solar Panel**. Was that a copy-paste? | Yes. Solar Panels are static structures, and teach mode applies to bots only |
| 2 | Should the **Sentinel Bot** also use teach mode? | Yes, for consistency: you teach it which area to survey |
| 3 | Is the **Droid Outlander** the player character on the next planet? | Yes. It plays the Protobot role on the next planet |
| 4 | What happens to the Protobot after ascension? | It stays at base as a helper and can be possessed for teach mode |
| 5 | Planet order? | Earth-like → Mars-like → Volcanic → Ice |
| 6 | How do hostile aliens behave, and on which planets? | A per-planet flag; simple creatures that approach and damage structures; never on Earth-like |
| 7 | How are relics shipped? | From the Satcom terminal |
| 8 | Target platform and camera? | PC, third-person |
| 9 | Do you own the *Mars Mission Pack*? | Not yet, so greybox placeholders until it is imported |
