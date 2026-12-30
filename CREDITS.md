# Credits

**Author:** Claude (Opus 5)

## Conventions

- **Commit trailer:** every Claude-authored commit ends with the line
  `Co-authored-by: Claude <noreply@anthropic.com>`.
- **Docs `Author:` line:** every doc under `docs/` (and this file) opens with
  an `**Author:**` line naming who wrote it.
- **`ASSET_PROVENANCE.md`:** mandatory for every generated asset — logs
  `model + license + prompt + seed`. Written by the asset agent, non-optional.
  A Blender render logs its Blender version, scripts, references and licences
  instead (DL-33 in `docs/decision-log.md`).
- **LoRA training pictures:** if a LoRA helped make a reference for Blender
  art, every CC BY and CC BY-SA picture it was trained on is credited here:
  title, source address, author, licence with version and link, and that it was
  used to train the LoRA. If the source names no author, the credit names the
  uploader and says so. The asset gate compares these lines with the LoRA's
  training manifest, so keep the format used below.

This file rolls up contributions per subsystem as work lands. Empty
sections are expected in Phase 0 — filled in as each subsystem gets its
first commit.

## Board (`tools/board`)

_(none yet — Phase 1)_

## Server (`server`)

_(none yet — Phase 4)_

## Client (`client`)

- Claude (Sonnet 5) — client dev-env: Godot 4 project, `godot-cpp`
  GDExtension scaffold, SCons build, headless smoke test, CI (T-0060/T-0061).

## Assets (`assets`)

_(none yet — Phase 6)_

## Style LoRA training photos (`assets/src/lora`)

`assets/final/lora/soviet_brutalism_style_v1.safetensors` was trained on 44 photos from
Wikimedia Commons, listed in `assets/src/lora/corpus.json`. The 36 below are licensed CC BY or
CC BY-SA. Each was used to train the LoRA, resized or cropped to the training size. The photos
themselves are not in this repo. The other 8 are CC0 and need no credit.

- [Moscow Narkomfin 6831](https://commons.wikimedia.org/wiki/File:Moscow_Narkomfin_6831.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_003`)
- [Narkomfin building 2015-11 1448726061](https://commons.wikimedia.org/wiki/File:Narkomfin_building_2015-11_1448726061.JPG) by Artem Svetlov, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_004`)
- [Exterieur van het Narkomfin, 2015](https://commons.wikimedia.org/wiki/File:Exterieur_van_het_Narkomfin,_2015.jpg) by Jeooren, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_005`)
- [Dom Narkomfin under renovation](https://commons.wikimedia.org/wiki/File:Dom_Narkomfin_under_renovation.jpg) by Amos Jackson, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_006`)
- [Moscow Leninsky33 8248](https://commons.wikimedia.org/wiki/File:Moscow_Leninsky33_8248.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_007`)
- [Moscow RadioStreet17b6 8747](https://commons.wikimedia.org/wiki/File:Moscow_RadioStreet17b6_8747.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_008`)
- [Moscow Spiridonovka24 0812](https://commons.wikimedia.org/wiki/File:Moscow_Spiridonovka24_0812.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_009`)
- [Москва, Тишинская площадь, 6](https://commons.wikimedia.org/wiki/File:%D0%9C%D0%BE%D1%81%D0%BA%D0%B2%D0%B0,_%D0%A2%D0%B8%D1%88%D0%B8%D0%BD%D1%81%D0%BA%D0%B0%D1%8F_%D0%BF%D0%BB%D0%BE%D1%89%D0%B0%D0%B4%D1%8C,_6.jpg) by AndyVolykhov, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_010`)
- [MAI building at Panfilova street 01](https://commons.wikimedia.org/wiki/File:MAI_building_at_Panfilova_street_01.JPG) by Andreykor, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_011`)
- [Гараж Совета народных комиссаров. Москва. Вид со стороны Каретного Ряда](https://commons.wikimedia.org/wiki/File:%D0%93%D0%B0%D1%80%D0%B0%D0%B6_%D0%A1%D0%BE%D0%B2%D0%B5%D1%82%D0%B0_%D0%BD%D0%B0%D1%80%D0%BE%D0%B4%D0%BD%D1%8B%D1%85_%D0%BA%D0%BE%D0%BC%D0%B8%D1%81%D1%81%D0%B0%D1%80%D0%BE%D0%B2._%D0%9C%D0%BE%D1%81%D0%BA%D0%B2%D0%B0._%D0%92%D0%B8%D0%B4_%D1%81%D0%BE_%D1%81%D1%82%D0%BE%D1%80%D0%BE%D0%BD%D1%8B_%D0%9A%D0%B0%D1%80%D0%B5%D1%82%D0%BD%D0%BE%D0%B3%D0%BE_%D0%A0%D1%8F%D0%B4%D0%B0.jpg) by Maratel, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_012`)
- [Moscow KhoromnyTupik2 1288](https://commons.wikimedia.org/wiki/File:Moscow_KhoromnyTupik2_1288.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_014`)
- [Gennady Shpalikov Tverskaya 7](https://commons.wikimedia.org/wiki/File:Gennady_Shpalikov_Tverskaya_7.jpg) by Amm789, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_016`)
- [Moscow Krasnoprudnaya Street 3-5 2020-11 1605107619](https://commons.wikimedia.org/wiki/File:Moscow_Krasnoprudnaya_Street_3-5_2020-11_1605107619.jpg) by Amm789, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_017`)
- [Москва, Большая Грузинская улица, 36, строение 3](https://commons.wikimedia.org/wiki/File:%D0%9C%D0%BE%D1%81%D0%BA%D0%B2%D0%B0,_%D0%91%D0%BE%D0%BB%D1%8C%D1%88%D0%B0%D1%8F_%D0%93%D1%80%D1%83%D0%B7%D0%B8%D0%BD%D1%81%D0%BA%D0%B0%D1%8F_%D1%83%D0%BB%D0%B8%D1%86%D0%B0,_36,_%D1%81%D1%82%D1%80%D0%BE%D0%B5%D0%BD%D0%B8%D0%B5_3.jpg) by AndyVolykhov, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_020`)
- [Main building of Moscow State University IMG 0042 01](https://commons.wikimedia.org/wiki/File:Main_building_of_Moscow_State_University_IMG_0042_01.jpg) by Sunny365days, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (`ref_023`)
- [Main building of Moscow State University IMG 0042 03](https://commons.wikimedia.org/wiki/File:Main_building_of_Moscow_State_University_IMG_0042_03.jpg) by Sunny365days, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (`ref_024`)
- [Moscou (novembre 2001) - 1](https://commons.wikimedia.org/wiki/File:Moscou_%28novembre_2001%29_-_1.jpg) by AntonyB, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_025`)
- [1964 Hammond Slides Moscow State](https://commons.wikimedia.org/wiki/File:1964_Hammond_Slides_Moscow_State.jpg) by Thomas Taylor Hammond (1920-1993), University of Virginia Center for Russian, East European, and Eurasian Studies, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_026`)
- [Hammond Slides MGU](https://commons.wikimedia.org/wiki/File:Hammond_Slides_MGU.jpg) by Thomas Taylor Hammond (1920-1993), University of Virginia Center for Russian, East European, and Eurasian Studies, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_027`)
- [Apartment House at Obvodny Canal SPB 01](https://commons.wikimedia.org/wiki/File:Apartment_House_at_Obvodny_Canal_SPB_01.jpg) by Alex 'Florstein' Fedorov, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_028`)
- [SPb ProspektStachek15 4661](https://commons.wikimedia.org/wiki/File:SPb_ProspektStachek15_4661.jpg) by Ludvig14, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_029`)
- [Щемиловский жилмассив (дом-«колбаса»)](https://commons.wikimedia.org/wiki/File:%D0%A9%D0%B5%D0%BC%D0%B8%D0%BB%D0%BE%D0%B2%D1%81%D0%BA%D0%B8%D0%B9_%D0%B6%D0%B8%D0%BB%D0%BC%D0%B0%D1%81%D1%81%D0%B8%D0%B2_%28%D0%B4%D0%BE%D0%BC-%C2%AB%D0%BA%D0%BE%D0%BB%D0%B1%D0%B0%D1%81%D0%B0%C2%BB%29.JPG) by Rasaddin, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_030`)
- [Геологический комитет, конструктивистский корпус](https://commons.wikimedia.org/wiki/File:%D0%93%D0%B5%D0%BE%D0%BB%D0%BE%D0%B3%D0%B8%D1%87%D0%B5%D1%81%D0%BA%D0%B8%D0%B9_%D0%BA%D0%BE%D0%BC%D0%B8%D1%82%D0%B5%D1%82,_%D0%BA%D0%BE%D0%BD%D1%81%D1%82%D1%80%D1%83%D0%BA%D1%82%D0%B8%D0%B2%D0%B8%D1%81%D1%82%D1%81%D0%BA%D0%B8%D0%B9_%D0%BA%D0%BE%D1%80%D0%BF%D1%83%D1%81.jpg) by Екатерина Борисова, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_031`)
- [Дрогобич (237)](https://commons.wikimedia.org/wiki/File:%D0%94%D1%80%D0%BE%D0%B3%D0%BE%D0%B1%D0%B8%D1%87_%28237%29.JPG) by ЯдвигаВереск, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_032`)
- [Фрагмент фасада будинку "Слово", вул. Культури, 9, м.Харків](https://commons.wikimedia.org/wiki/File:%D0%A4%D1%80%D0%B0%D0%B3%D0%BC%D0%B5%D0%BD%D1%82_%D1%84%D0%B0%D1%81%D0%B0%D0%B4%D0%B0_%D0%B1%D1%83%D0%B4%D0%B8%D0%BD%D0%BA%D1%83_%22%D0%A1%D0%BB%D0%BE%D0%B2%D0%BE%22,_%D0%B2%D1%83%D0%BB._%D0%9A%D1%83%D0%BB%D1%8C%D1%82%D1%83%D1%80%D0%B8,_9,_%D0%BC.%D0%A5%D0%B0%D1%80%D0%BA%D1%96%D0%B2.JPG) by Denis Vitchenko, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (`ref_033`)
- [Комплекс залізничного вокзалу — станція Ніжин, де в роки нацистської окупації діяло 5 підпільних груп 74-104-0062 04](https://commons.wikimedia.org/wiki/File:%D0%9A%D0%BE%D0%BC%D0%BF%D0%BB%D0%B5%D0%BA%D1%81_%D0%B7%D0%B0%D0%BB%D1%96%D0%B7%D0%BD%D0%B8%D1%87%D0%BD%D0%BE%D0%B3%D0%BE_%D0%B2%D0%BE%D0%BA%D0%B7%D0%B0%D0%BB%D1%83_%E2%80%94_%D1%81%D1%82%D0%B0%D0%BD%D1%86%D1%96%D1%8F_%D0%9D%D1%96%D0%B6%D0%B8%D0%BD,_%D0%B4%D0%B5_%D0%B2_%D1%80%D0%BE%D0%BA%D0%B8_%D0%BD%D0%B0%D1%86%D0%B8%D1%81%D1%82%D1%81%D1%8C%D0%BA%D0%BE%D1%97_%D0%BE%D0%BA%D1%83%D0%BF%D0%B0%D1%86%D1%96%D1%97_%D0%B4%D1%96%D1%8F%D0%BB%D0%BE_5_%D0%BF%D1%96%D0%B4%D0%BF%D1%96%D0%BB%D1%8C%D0%BD%D0%B8%D1%85_%D0%B3%D1%80%D1%83%D0%BF_74-104-0062_04.jpg) by Klymenko Tatyana, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_034`)
- [Mariupol 2007 (33)](https://commons.wikimedia.org/wiki/File:Mariupol_2007_%2833%29.jpg) by Olegzima (uploader; no author named on Commons), [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (`ref_035`)
- [National Academy for Public Administration (Ukraine)](https://commons.wikimedia.org/wiki/File:National_Academy_for_Public_Administration_%28Ukraine%29.jpg) by Pressnapa, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (`ref_036`)
- [Poltava Regional Library](https://commons.wikimedia.org/wiki/File:Poltava_Regional_Library.JPG) by Pavlo1, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (`ref_037`)
- [Kozelnytska 4 Lviv](https://commons.wikimedia.org/wiki/File:Kozelnytska_4_Lviv.jpg) by ElisavetaIvanova, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_038`)
- [2025-02-08 45 Vazha-Pshavela Avenue](https://commons.wikimedia.org/wiki/File:2025-02-08_45_Vazha-Pshavela_Avenue.jpg) by Yuri Samoylov, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_039`)
- [Former Building of the Science-Technology Department of the National Scientific Library of Georgia, Tbilisi](https://commons.wikimedia.org/wiki/File:Former_Building_of_the_Science-Technology_Department_of_the_National_Scientific_Library_of_Georgia,_Tbilisi.jpg) by FingerWiki, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_040`)
- [House in Krasny Pereulok III](https://commons.wikimedia.org/wiki/File:House_in_Krasny_Pereulok_III.JPG) by Николай Путин, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (`ref_041`)
- [Philharmony-kostroma](https://commons.wikimedia.org/wiki/File:Philharmony-kostroma.jpg) by A.Savin, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (`ref_042`)
- [Сморгонский районный исполнительный комитет](https://commons.wikimedia.org/wiki/File:%D0%A1%D0%BC%D0%BE%D1%80%D0%B3%D0%BE%D0%BD%D1%81%D0%BA%D0%B8%D0%B9_%D1%80%D0%B0%D0%B9%D0%BE%D0%BD%D0%BD%D1%8B%D0%B9_%D0%B8%D1%81%D0%BF%D0%BE%D0%BB%D0%BD%D0%B8%D1%82%D0%B5%D0%BB%D1%8C%D0%BD%D1%8B%D0%B9_%D0%BA%D0%BE%D0%BC%D0%B8%D1%82%D0%B5%D1%82.jpg) by Herasimchyk, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (`ref_043`)
- [Arkadak. House of Culture 04524](https://commons.wikimedia.org/wiki/File:Arkadak._House_of_Culture_04524.jpg) by Krupski Oleg, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) (`ref_044`)

## Audio (`assets` audio pipeline)

_(none yet — Phase 7)_

## Foundation (Phase 0)

- Claude (Opus 5) — repo scaffolding, docs, conventions (this phase).
