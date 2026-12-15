# Channel Plays

Read the [glossary](../../GLOSSARY.md) and the relevant [decisions](../adr/) before changing behaviour.
Use the same names in issues, tests and code. Keep one glossary for the whole project.
Record a new decision when a trade-off would be costly to reverse and hard to infer from the code.

## Questions for a gameplay change

- Who is talking to whom? Members can discuss the account without giving an instruction.
- What did the player choose? Preserve the method, constraints and stopping point they specified.
- What can the AI decide? Give it reliable game information and reusable tools. Leave room for new strategies.
- What would another player see? Check the reply, the game result and the receipt against the same request.

For example, one player can ask for a new fishing routine. Another can ask about the catch while it runs.
The question should leave the routine alone. A request to change the routine needs its own instruction.

For a recurring failure, reproduce one missed behaviour in the closest fixture. Record the expected change, the action that must never happen and what a spectator should see. Review repository standards and the player’s request independently. For a live claim, give the commit, scenario and level of evidence next to the claim. A healthy service alone says nothing about a quest hand-in.

Use the [player guide](../playing-in-discord.md) for player controls and the [design](../design.md) for the execution rules.
Test the conversation through the guild and the result through the Discord output. Keep live game evidence separate from simulated results.
