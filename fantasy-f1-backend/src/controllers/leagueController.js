const League = require('../models/League');
const User = require('../models/User');
const RaceResult = require('../models/RaceResult');
const RaceSelection = require('../models/RaceSelection');
const RaceCalendar = require('../models/RaceCalendar');
const { initializeRaceSelections, initializeAllRaceSelections } = require('../utils/raceUtils');
const LeagueLeaderboard = require('../models/LeagueLeaderboard');
const UsedSelection = require('../models/UsedSelection');
const { initializeLeaderboard } = require('../utils/initializeLeaderboard');

// Function to generate a unique league code
const generateLeagueCode = async () => {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code;
  let isUnique = false;

  while (!isUnique) {
    // Generate a 6-character code
    code = '';
    for (let i = 0; i < 6; i++) {
      code += characters.charAt(Math.floor(Math.random() * characters.length));
    }

    // Check if the code already exists
    const existingLeague = await League.findOne({ code });
    if (!existingLeague) {
      isUnique = true;
    }
  }

  return code;
};

const createLeague = async (req, res) => {
    try {
        return res.status(403).json({
            error: 'The season is now over, league creation will be available again in 2027',
            message: 'The season is now over, league creation will be available again in 2027'
        });

        const { name, description } = req.body;
        const code = await generateLeagueCode();
        // New leagues use 2026 season (explicit so server date/cache never yields test year e.g. 3026)
        const currentYear = new Date().getFullYear();
        const season = (currentYear >= 2025 && currentYear <= 2026) ? 2026 : currentYear;

        const now = new Date();
        const league = new League({
            name,
            description,
            owner: req.user._id,
            members: [req.user._id],
            memberJoinDates: [{ user: req.user._id, joinedAt: now }],
            code,
            season
        });

        await league.save();

        // Return the league immediately, initialize race selections in the background
        res.status(201).json(league);

        // Initialize empty race selections for all races asynchronously (non-blocking)
        initializeAllRaceSelections(league._id).catch(err => {
            console.error(`Error initializing race selections for league ${league._id}:`, err);
        });
    } catch (error) {
        console.error('Error creating league:', error);
        res.status(500).json({ message: 'Error creating league' });
    }
};

const joinLeague = async (req, res) => {
    try {
        const { code } = req.body;
        const userId = req.user._id;

        const league = await League.findOne({ code });
        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }

        // Check if this league is closed to new joins (e.g. JOIN_LOCKED_LEAGUES=TheFantasyLeague2026)
        const lockedList = (process.env.JOIN_LOCKED_LEAGUES || '')
            .split(',')
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
        const leagueNameMatch = (league.name || '').trim().toLowerCase();
        const leagueCodeMatch = (league.code || '').trim().toLowerCase();
        const isJoinLocked = lockedList.some(
            key => key === leagueNameMatch || key === leagueCodeMatch
        );
        if (isJoinLocked) {
            return res.status(400).json({
                error: 'Sorry, the time to join this league has now expired. You can still create your own or join your friends'
            });
        }

        if (league.members.includes(userId)) {
            return res.status(400).json({ message: 'Already a member of this league' });
        }

        const maxMembers = league.settings?.maxMembers ?? 20;
        if (league.members.length >= maxMembers) {
            return res.status(400).json({ message: 'League is full' });
        }

        league.members.push(userId);
        if (!league.memberJoinDates) {
            league.memberJoinDates = [];
        }
        league.memberJoinDates.push({ user: userId, joinedAt: new Date() });
        await league.save();

        // Return the league immediately, initialize race selections in the background
        res.json(league);

        // Initialize empty race selections for the new member asynchronously (non-blocking)
        (async () => {
            try {
                const races = await RaceCalendar.find({}).select('_id round');
                for (const race of races) {
                    await initializeRaceSelections(league._id, race._id, race.round);
                }

                // Trigger leaderboard initialization/update for this league and season
                await initializeLeaderboard(league._id, league.season);
            } catch (err) {
                console.error(`Error initializing race selections for new member in league ${league._id}:`, err);
            }
        })();
    } catch (error) {
        console.error('Error joining league:', error);
        res.status(500).json({ message: 'Error joining league' });
    }
};

const getLeague = async (req, res) => {
    try {
        const { id } = req.params;
        const league = await League.findById(id)
            .populate('owner', 'username email')
            .populate('members', 'username email');

        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }

        const now = new Date();
        const leagueSeason = league.season;
        const recentThreshold = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        // Scope to this league's season so activeSeason never drifts (e.g. global 2025 result vs 2026 league).
        const recentCompletedRace = await RaceResult.findOne({
            status: 'completed',
            season: leagueSeason,
            updatedAt: { $gte: recentThreshold }
        }).sort({ updatedAt: -1 }).select('season').lean();
        const nextRace = await RaceCalendar.findOne({
            season: leagueSeason,
            date: { $gte: now }
        })
            .sort({ date: 1 })
            .select('season')
            .lean();
        const activeSeason = recentCompletedRace?.season || nextRace?.season || leagueSeason;

        res.json({
            id: league._id,
            name: league.name,
            description: league.description,
            code: league.code,
            season: league.season,
            activeSeason,
            owner: {
                id: league.owner._id,
                username: league.owner.username,
                email: league.owner.email
            },
            members: league.members.map(member => ({
                id: member._id,
                username: member.username,
                email: member.email
            })),
            createdAt: league.createdAt,
            updatedAt: league.updatedAt
        });
    } catch (error) {
        console.error('Error in getLeague:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

const getLeagueMembers = async (req, res) => {
    try {
        const { id } = req.params;
        const league = await League.findById(id)
            .populate('members', 'username email');

        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }

        res.json({
            leagueId: league._id,
            leagueName: league.name,
            members: league.members.map(member => ({
                id: member._id,
                username: member.username,
                email: member.email
            })),
            total: league.members.length
        });
    } catch (error) {
        console.error('Error in getLeagueMembers:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

const getLeagueSelections = async (req, res) => {
    try {
        const { id } = req.params;
        
        // Get current race using RaceResult
        const currentRace = await RaceResult.findOne({
            date: { $gte: new Date() }
        }).sort({ date: 1 });

        if (!currentRace) {
            return res.status(404).json({ message: 'No upcoming race found' });
        }

        // Get all selections for this race in the league
        const selections = await RaceSelection.find({
            league: id,
            race: currentRace._id
        }).populate('user', 'username email')
          .populate('league', 'name');

        // Format response
        const formattedSelections = selections.map(selection => ({
            id: selection._id,
            user: {
                id: selection.user._id,
                username: selection.user.username,
                email: selection.user.email
            },
            league: {
                id: selection.league._id,
                name: selection.league.name
            },
            selections: {
                mainDriver: selection.mainDriver,
                reserveDriver: selection.reserveDriver,
                team: selection.team
            },
            createdAt: selection.createdAt,
            updatedAt: selection.updatedAt
        }));

        res.json({
            race: {
                id: currentRace._id,
                name: currentRace.raceName,
                round: currentRace.round,
                date: currentRace.date
            },
            selections: formattedSelections,
            total: formattedSelections.length
        });
    } catch (error) {
        console.error('Error in getLeagueSelections:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

const getLeagueByCode = async (req, res) => {
    try {
        const { code } = req.params;
        const league = await League.findOne({ code })
            .populate('owner', 'username email')
            .populate('members', 'username email');

        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }

        res.json({
            id: league._id,
            name: league.name,
            code: league.code,
            owner: {
                id: league.owner._id,
                username: league.owner.username,
                email: league.owner.email
            },
            members: league.members.map(member => ({
                id: member._id,
                username: member.username,
                email: member.email
            })),
            createdAt: league.createdAt,
            updatedAt: league.updatedAt
        });
    } catch (error) {
        console.error('Error in getLeagueByCode:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

const getUserLeagues = async (req, res) => {
  try {
    const userId = req.user.id;
    
    const leagues = await League.find({
      $or: [
        { owner: userId },
        { members: userId }
      ]
    }).sort({ createdAt: -1 });

    res.status(200).json(leagues);
  } catch (error) {
    console.error('Error fetching user leagues:', error);
    res.status(500).json({ error: 'Failed to fetch user leagues' });
  }
};

const deleteLeague = async (req, res) => {
    try {
        const { id } = req.params;
        // Find the league and check if user is the owner
        const league = await League.findById(id);
        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }
        // Check if the user is the owner
        if (league.owner.toString() !== req.user._id.toString()) {
            return res.status(403).json({ message: 'Only the league owner can delete the league' });
        }
        // Delete all related data
        await Promise.all([
            RaceSelection.deleteMany({ league: id }),
            RaceResult.deleteMany({ league: id }),
            LeagueLeaderboard.deleteMany({ league: id }),
            UsedSelection.deleteMany({ league: id }),
            League.findByIdAndDelete(id)
        ]);
        res.json({ message: 'League deleted successfully' });
    } catch (error) {
        console.error('Error in deleteLeague:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

/**
 * Abandon a league (user leaves the league and all their data for that league is deleted)
 * Only non-owners can abandon a league.
 */
const abandonLeague = async (req, res) => {
    try {
        const { id } = req.params; // league id
        const userId = req.user._id;
        const league = await League.findById(id);
        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }
        // Prevent owner from abandoning their own league
        if (league.owner.toString() === userId.toString()) {
            return res.status(400).json({ message: 'League owner cannot abandon their own league. Delete the league instead.' });
        }
        // Remove user from members array and join tracking
        league.members = league.members.filter(memberId => memberId.toString() !== userId.toString());
        if (league.memberJoinDates && league.memberJoinDates.length) {
            league.memberJoinDates = league.memberJoinDates.filter(
                (e) => e.user && e.user.toString() !== userId.toString()
            );
        }
        await league.save();
        // Delete all user data for this league
        await Promise.all([
            RaceSelection.deleteMany({ league: id, user: userId }),
            UsedSelection.deleteMany({ league: id, user: userId })
            // Add more deletions if needed (e.g., statistics, leaderboard entries for this user)
        ]);
        res.json({ message: 'You have left the league and your data has been removed.' });
    } catch (error) {
        console.error('Error in abandonLeague:', error);
        res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get league opponents with their remaining selections
 * Updated to use cycle logic and filter out future race selections
 */
const getLeagueOpponents = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user._id;
        
        // Get league and verify user is a member
        const league = await League.findById(id);
        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }
        
        if (!league.members.includes(userId)) {
            return res.status(403).json({ message: 'You are not a member of this league' });
        }
        
        // Get all league members except current user
        const opponents = await User.find({
            _id: { $in: league.members.filter(memberId => memberId.toString() !== userId.toString()) }
        }, 'username avatar');
        
        // Filter out any null opponents (shouldn't happen but safety check)
        const validOpponents = opponents.filter(opponent => opponent && opponent._id);
        
        // Get all UsedSelection documents for opponents
        const usedSelections = await UsedSelection.find({
            user: { $in: validOpponents.map(opponent => opponent._id) },
            league: id
        });
        
        // Get all future race selections for opponents (to hide them)
        const now = new Date();
        const futureRaces = await RaceCalendar.find({
            season: league.season,
            date: { $gt: now }
        }).sort({ date: 1 });
        
        const futureRaceSelections = await RaceSelection.find({
            league: id,
            round: { $in: futureRaces.map(race => race.round) },
            user: { $in: validOpponents.map(opponent => opponent._id) }
        });
        
        // Create a map of future selections by user
        const futureSelectionsMap = {};
        futureRaceSelections.forEach(selection => {
            const userId = selection.user.toString();
            if (!futureSelectionsMap[userId]) {
                futureSelectionsMap[userId] = {
                    hasMainDriver: !!selection.mainDriver,
                    hasReserveDriver: !!selection.reserveDriver,
                    hasTeam: !!selection.team,
                    mainDriver: selection.mainDriver,
                    reserveDriver: selection.reserveDriver,
                    team: selection.team
                };
            }
        });
        
        // Import F1 data loader and get season-specific data
        const { getAllF1Data } = require('../constants/f1DataLoader');
        const f1Data = getAllF1Data(league.season);
        
        // Get all available drivers and teams
        const allDrivers = f1Data.drivers.map(driver => driver.name);
        const allTeams = f1Data.teams.map(team => team.name);
        
        // Create mapping from short names to full names
        const shortNameToFullName = {};
        f1Data.drivers.forEach(driver => {
            shortNameToFullName[driver.shortName] = driver.name;
        });
        
        const teamNameMapping = {};
        f1Data.teams.forEach(team => {
            // Map the canonical name to itself
            teamNameMapping[team.name] = team.name;
            // Map short name to canonical name
            teamNameMapping[team.shortName] = team.name;
            // Map all alternate names to canonical name
            team.alternateNames.forEach(altName => {
                teamNameMapping[altName] = team.name;
            });
        });
        
        // Calculate remaining selections for each opponent using cycle logic
        const opponentsData = validOpponents.map(opponent => {
            const userId = opponent._id.toString();
            const usedSelection = usedSelections.find(us => us.user.toString() === userId);
            const futureSelections = futureSelectionsMap[userId] || { hasMainDriver: false, hasReserveDriver: false, hasTeam: false };
            
            // Get current cycle usage: use unified driverCycles/teamCycles (fallback to legacy mainDriverCycles/reserveDriverCycles for migration)
            let usedMainDrivers = 0;
            let usedReserveDrivers = 0;
            let usedTeams = 0;
            let usedMainDriversList = [];
            let usedReserveDriversList = [];
            let usedTeamsList = [];

            if (usedSelection) {
                const lastDriverCycleIndex = (usedSelection.driverCycles && usedSelection.driverCycles.length > 0)
                    ? usedSelection.driverCycles.length - 1
                    : -1;
                const lastTeamCycleIndex = (usedSelection.teamCycles && usedSelection.teamCycles.length > 0)
                    ? usedSelection.teamCycles.length - 1
                    : -1;

                if (lastDriverCycleIndex >= 0) {
                    const usedDriversInCycle = usedSelection.driverCycles[lastDriverCycleIndex] || [];
                    usedMainDriversList = usedDriversInCycle;
                    usedReserveDriversList = usedDriversInCycle;
                    usedMainDrivers = usedDriversInCycle.length;
                    usedReserveDrivers = usedDriversInCycle.length;
                } else {
                    const lastMainIdx = (usedSelection.mainDriverCycles && usedSelection.mainDriverCycles.length > 0)
                        ? usedSelection.mainDriverCycles.length - 1 : -1;
                    const lastReserveIdx = (usedSelection.reserveDriverCycles && usedSelection.reserveDriverCycles.length > 0)
                        ? usedSelection.reserveDriverCycles.length - 1 : -1;
                    usedMainDriversList = lastMainIdx >= 0 ? (usedSelection.mainDriverCycles[lastMainIdx] || []) : [];
                    usedReserveDriversList = lastReserveIdx >= 0 ? (usedSelection.reserveDriverCycles[lastReserveIdx] || []) : [];
                    usedMainDrivers = usedMainDriversList.length;
                    usedReserveDrivers = usedReserveDriversList.length;
                }

                if (lastTeamCycleIndex >= 0) {
                    usedTeamsList = usedSelection.teamCycles[lastTeamCycleIndex] || [];
                    usedTeams = usedTeamsList.length;
                } else {
                    const lastTeamIdx = (usedSelection.teamCycles && usedSelection.teamCycles.length > 0)
                        ? usedSelection.teamCycles.length - 1 : -1;
                    usedTeamsList = lastTeamIdx >= 0 ? (usedSelection.teamCycles[lastTeamIdx] || []) : [];
                    usedTeams = usedTeamsList.length;
                }
            }

            // Adjust for future race selections (hide them to maintain secrecy)
            if (futureSelections.hasMainDriver) usedMainDrivers -= 1;
            if (futureSelections.hasReserveDriver) usedReserveDrivers -= 1;
            if (futureSelections.hasTeam) usedTeams -= 1;

            // Calculate remaining
            const remainingMainDrivers = Math.max(0, 20 - usedMainDrivers);
            const remainingReserveDrivers = Math.max(0, 20 - usedReserveDrivers);
            const remainingTeams = Math.max(0, 10 - usedTeams);
            
            // Convert short names to full names for drivers
            const usedMainDriversFull = usedMainDriversList.map(shortName => shortNameToFullName[shortName] || shortName);
            const usedReserveDriversFull = usedReserveDriversList.map(shortName => shortNameToFullName[shortName] || shortName);
            const usedTeamsFull = usedTeamsList.map(teamName => teamNameMapping[teamName] || teamName);
            
            // Get the actual remaining drivers/teams (filter out used ones)
            // BUT: if there are future selections, we need to include them in the list for secrecy
            let remainingMainDriversList = allDrivers.filter(driver => !usedMainDriversFull.includes(driver));
            let remainingReserveDriversList = allDrivers.filter(driver => !usedReserveDriversFull.includes(driver));
            let remainingTeamsList = allTeams.filter(team => !usedTeamsFull.includes(team));
            
            // If opponent has future selections, we need to add them back to the list
            // to maintain secrecy (opponents can't tell what was selected for future races)
            if (futureSelections.hasMainDriver) {
                const futureMainDriver = futureSelections.mainDriver;
                const futureMainFull = futureMainDriver ? (shortNameToFullName[futureMainDriver] || futureMainDriver) : null;
                if (futureMainFull && !remainingMainDriversList.includes(futureMainFull)) {
                    remainingMainDriversList.push(futureMainFull);
                }
            }
            if (futureSelections.hasReserveDriver) {
                const futureReserveDriver = futureSelections.reserveDriver;
                const futureReserveFull = futureReserveDriver ? (shortNameToFullName[futureReserveDriver] || futureReserveDriver) : null;
                if (futureReserveFull && !remainingReserveDriversList.includes(futureReserveFull)) {
                    remainingReserveDriversList.push(futureReserveFull);
                }
            }
            if (futureSelections.hasTeam) {
                const futureTeam = futureSelections.team;
                const futureTeamCanonical = futureTeam ? (teamNameMapping[futureTeam] || futureTeam) : null;
                if (futureTeamCanonical && !remainingTeamsList.includes(futureTeamCanonical)) {
                    remainingTeamsList.push(futureTeamCanonical);
                }
            }
            
            // Show the actual remaining drivers/teams for all opponents
            // This maintains secrecy - future selections are included in the list
            // so opponents can't tell what was selected for future races
            
            // If opponent has future race selections, we need to include them in the list
            // to maintain secrecy (opponents can't tell what was selected)
            // The future selection itself should be visible in the list
            if (futureSelections.hasMainDriver) {
                // The future selection is already in the remaining list, but we need to ensure
                // the count matches the list length. Since we're showing the future selection,
                // we don't need to add anything - the list should already contain it.
                console.log(`[Debug] Bonomett main drivers - remaining list length: ${remainingMainDriversList.length}, count: ${remainingMainDrivers}`);
            }
            if (futureSelections.hasReserveDriver) {
                console.log(`[Debug] Bonomett reserve drivers - remaining list length: ${remainingReserveDriversList.length}, count: ${remainingReserveDrivers}`);
            }
            if (futureSelections.hasTeam) {
                console.log(`[Debug] Bonomett teams - remaining list length: ${remainingTeamsList.length}, count: ${remainingTeams}`);
            }
            
            console.log(`[Opponents] User: ${opponent.username}`);
            console.log(`[Opponents] Used in cycles:`, { usedMainDrivers, usedReserveDrivers, usedTeams });
            console.log(`[Opponents] Future selections:`, futureSelections);
            console.log(`[Opponents] Remaining:`, { remainingMainDrivers, remainingReserveDrivers, remainingTeams });
            console.log(`[Opponents] Remaining lists length:`, { 
                mainDrivers: remainingMainDriversList.length, 
                reserveDrivers: remainingReserveDriversList.length, 
                teams: remainingTeamsList.length 
            });
            console.log(`[Opponents] Remaining lists:`, { 
                mainDrivers: remainingMainDriversList, 
                reserveDrivers: remainingReserveDriversList, 
                teams: remainingTeamsList 
            });
            
            return {
                id: opponent._id,
                username: opponent.username,
                avatar: opponent.avatar,
                remainingDrivers: remainingMainDrivers,
                remainingTeams: remainingTeams,
                remainingSelections: {
                    mainDrivers: remainingMainDriversList,
                    reserveDrivers: remainingReserveDriversList,
                    teams: remainingTeamsList
                }
            };
        });
        
        res.json(opponentsData);
    } catch (error) {
        console.error('Error in getLeagueOpponents:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

/**
 * Get final standings for a completed league
 * Only accessible to league members
 */
const getLeagueFinalStandings = async (req, res) => {
    try {
        const { id: leagueId } = req.params;
        const userId = req.user.id;

        // Find the league
        const league = await League.findById(leagueId);
        if (!league) {
            return res.status(404).json({ message: 'League not found' });
        }

        // Check if user is a member
        const isMember = league.members.some(
            member => member.toString() === userId.toString()
        ) || league.owner.toString() === userId.toString();

        if (!isMember) {
            return res.status(403).json({ message: 'You are not a member of this league' });
        }

        // Check if league is completed
        if (league.seasonStatus !== 'completed') {
            return res.status(400).json({ 
                message: 'League season is not yet completed',
                seasonStatus: league.seasonStatus
            });
        }

        // Check if final standings exist
        if (!league.finalStandings) {
            return res.status(404).json({ message: 'Final standings not available for this league' });
        }

        // Return final standings
        res.json({
            leagueId: league._id,
            leagueName: league.name,
            season: league.season,
            finalStandings: league.finalStandings
        });
    } catch (error) {
        console.error('Error getting league final standings:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

module.exports = {
    createLeague: createLeague,
    joinLeague: joinLeague,
    getLeague: getLeague,
    getLeagueByCode: getLeagueByCode,
    getLeagueMembers: getLeagueMembers,
    getLeagueSelections: getLeagueSelections,
    getUserLeagues: getUserLeagues,
    deleteLeague: deleteLeague,
    abandonLeague: abandonLeague,
    getLeagueOpponents: getLeagueOpponents,
    getLeagueFinalStandings: getLeagueFinalStandings
}; 