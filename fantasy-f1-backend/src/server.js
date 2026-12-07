require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const cron = require('node-cron');
const { generalLimiter, authLimiter, sensitiveLimiter } = require('./middleware/rateLimiter');
const { 
    discoverMotorsportSlugs, 
    scrapeMotorsportResultsByType,
    loadSlugsFromFile,
    saveSlugsToFile,
    initializeScraperSystem,
    runScraper
} = require('./scrapers/motorsportScraper');
// Temporarily disabled token cleanup to fix import issues
// const { cleanupExpiredTokens } = require('./utils/tokenUtils.js');
const { ROUND_TO_RACE } = require('./constants/roundMapping');
const RaceResult = require('./models/RaceResult');
const RaceCalendar = require('./models/RaceCalendar');
const League = require('./models/League');
const User = require('./models/User');
const { processRawResults, calculateTeamPoints } = require('./utils/scoringUtils');
const { sendReminderEmails, sendPrizesAnnouncementEmails } = require('./services/reminderService');
const AutoSelectionService = require('./services/AutoSelectionService');
const { isCalendarRaceCancelled } = require('./utils/raceCalendarUtils');

const app = require('./app');

async function shouldProcessRace(round, raceName) {
    try {
        const now = new Date();
        const raceDate = ROUND_TO_RACE[round].date;
        
        // Check if race already has data in database
        const existingRace = await RaceResult.findOne({ round });
        if (existingRace && existingRace.results && existingRace.results.length > 0) {
            console.log(`⏭️ Skipping ${raceName} (round ${round}) - Race already has results in database`);
            return false;
        }
        
        // Check if we have a valid slug for this race
        try {
            const slugs = await loadSlugsFromFile();
            if (!slugs[raceName]) {
                console.log(`⏭️ Skipping ${raceName} (round ${round}) - No valid slug found`);
                return false;
            }
        } catch (error) {
            console.log(`⏭️ Skipping ${raceName} (round ${round}) - Error loading slugs: ${error.message}`);
            return false;
        }
        
        // For future races, create an empty race result
        if (raceDate > now) {
            console.log(`📅 Creating empty race result for future race: ${raceName} (round ${round})`);
            const raceData = {
                round,
                raceName,
                circuit: ROUND_TO_RACE[round].circuit,
                date: raceDate,
                raceStart: ROUND_TO_RACE[round].raceStart,
                qualifyingStart: ROUND_TO_RACE[round].qualifyingStart,
                status: 'scheduled',
                isSprintWeekend: ROUND_TO_RACE[round].isSprintWeekend || false,
                results: [],
                teamResults: [],
                sprintResults: null,
                sprintTeamResults: null
            };
            
            await RaceResult.findOneAndUpdate(
                { round },
                raceData,
                { upsert: true, new: true }
            );
            return false;
        }
        
        console.log(`✅ Will process ${raceName} (round ${round})`);
        return true;
    } catch (error) {
        console.error(`❌ Error checking if race should be processed:`, error);
        return false;
    }
}

async function saveRaceResults(round, raceName, raceResults, sprintResults) {
    try {
        // Get existing race result to determine season, or use current year as default
        const existingRace = await RaceResult.findOne({ round });
        const season = existingRace?.season || new Date().getFullYear();

        const cal = await RaceCalendar.findOne({ round: parseInt(round, 10), season });
        if (isCalendarRaceCancelled(cal)) {
            console.log(`⏭️ Round ${round} (${season}) is cancelled; skipping saveRaceResults`);
            return null;
        }
        
        // Calculate team points (race + sprint when available)
        const teamResults = calculateTeamPoints(raceResults, sprintResults || [], season);

        // Process driver results
        const processedRaceResults = raceResults.map(result => ({
            ...result,
            points: result.rawPoints,
            status: result.status || 'Finished'
        }));

        const processedSprintResults = sprintResults ? sprintResults.map(result => ({
            ...result,
            points: result.rawPoints,
            status: result.status || 'Finished'
        })) : null;

        // Create or update race result
        const raceData = {
            round,
            raceName,
            results: processedRaceResults,
            teamResults,
            sprintResults: processedSprintResults,
            status: 'completed', // CRITICAL: Set status to completed to trigger post-save hook
            lastUpdated: new Date()
        };

        const race = await RaceResult.findOneAndUpdate(
            { round },
            raceData,
            { upsert: true, new: true }
        );

        console.log(`💾 Saved results for ${raceName} (round ${round}) to database with status: ${race.status}`);
        console.log(`🎯 Post-save hook should now trigger automatic points calculation for all users`);
        return race;
    } catch (error) {
        console.error(`❌ Error saving results for ${raceName}:`, error);
        throw error;
    }
}

async function processRace(round, raceName, slug) {
    try {
        console.log(`\n🏎 Processing ${raceName} (round ${round})...`);
        
        // Get race results
        const raceResults = await scrapeMotorsportResultsByType(slug);
        if (!raceResults || raceResults.length === 0) {
            console.log(`❌ No results found for ${raceName}`);
            return;
        }

        // Get sprint results if it's a sprint weekend
        let sprintResults = null;
        if (ROUND_TO_RACE[round].isSprintWeekend) {
            sprintResults = await scrapeMotorsportResultsByType(slug, true);
            if (!sprintResults || sprintResults.length === 0) {
                console.log(`⚠️ No sprint results found for ${raceName}`);
            }
        }

        // Save results to database (this will trigger automatic points calculation via post-save hook)
        const savedRace = await saveRaceResults(round, raceName, raceResults, sprintResults);

        console.log(`✅ Finished processing ${raceName}`);
    } catch (error) {
        console.error(`❌ Error processing ${raceName}:`, error);
        throw error;
    }
}

// Start the server
const port = process.env.PORT || 5000;
app.listen(port, async () => {
    console.log(`🚀 Server running on port ${port}`);
    
    try {
        // Connect to MongoDB
        await mongoose.connect(process.env.MONGODB_URI);
        console.log('📦 Connected to MongoDB');
        
        // Initialize scraper system
        console.log('🔄 Initializing scraper system...');
        await initializeScraperSystem();
        
        // Run scraper immediately
        console.log('🏎 Running initial race results update...');
        await runScraper();
        
        // Schedule token cleanup (run daily at 2 AM) - Temporarily disabled
        // cron.schedule('0 2 * * *', async () => {
        //     console.log('🧹 Running scheduled token cleanup...');
        //     try {
        //         const cleanedCount = await cleanupExpiredTokens();
        //         console.log(`✅ Cleaned up ${cleanedCount} expired tokens`);
        //     } catch (error) {
        //         console.error('❌ Error during token cleanup:', error);
        //     }
        // });
        
        // Schedule reminder emails (run daily at 7:45 PM UK time)
        cron.schedule('45 19 * * *', async () => {
            console.log('🔔 Running scheduled reminder emails at 7:45 PM UK time...');
            try {
                const result = await sendReminderEmails();
                console.log(`✅ Reminder emails sent: ${result.sent}, skipped: ${result.skipped}`);
            } catch (error) {
                console.error('❌ Error during reminder emails:', error);
            }
        }, { timezone: 'Europe/London' });
        
        // Helper function to process season archive for completed leagues
        const processSeasonArchive = async (season, triggerReason = 'scheduled') => {
            try {
                const { isSeasonComplete, updateLeagueWithFinalStandings } = require('./controllers/seasonController');
                const League = require('./models/League');
                
                console.log(`📅 Processing season ${season} archive (triggered by: ${triggerReason})`);
                const seasonComplete = await isSeasonComplete(season);
                
                if (seasonComplete) {
                    console.log(`🏁 Season ${season} is complete! Processing final standings for all leagues...`);

                    const openLeagues = await League.find({
                        season: season,
                        $or: [
                            { seasonStatus: { $ne: 'completed' } },
                            { finalStandings: { $exists: false } },
                            { finalStandings: null }
                        ]
                    }).select('name seasonStatus');

                    for (const league of openLeagues) {
                        try {
                            console.log(`📌 Closing league: ${league.name} (${league._id}), current status: ${league.seasonStatus}`);
                            await updateLeagueWithFinalStandings(league._id, season, true);
                            console.log(`✅ League marked complete: ${league.name}`);
                        } catch (closeError) {
                            console.error(`❌ Failed to mark league complete: ${league.name}`, closeError);
                        }
                    }
                    
                    // Get all completed leagues for this season that have finalStandings
                    // This will send emails to all completed leagues
                    const leagues = await League.find({ 
                        season: season,
                        seasonStatus: 'completed',
                        finalStandings: { $exists: true, $ne: null }
                    }).populate('members', 'email username');
                    
                    console.log(`📊 Found ${leagues.length} completed league(s) to send season archive emails`);
                    
                    // Process each league - send emails only (don't update standings again)
                    let successCount = 0;
                    let errorCount = 0;
                    for (const league of leagues) {
                        try {
                            console.log(`📄 Sending season archive email for league: ${league.name} (${league._id})`);
                            
                            // Generate and send PDF without updating standings again
                            const { getSeasonArchiveData } = require('./utils/seasonArchiveData');
                            const { generateSeasonArchivePdf } = require('./utils/seasonArchivePdf');
                            const { sendSeasonArchiveToLeague } = require('./utils/email');
                            
                            const seasonData = await getSeasonArchiveData(league._id, season);
                            const pdfBuffer = await generateSeasonArchivePdf(seasonData.league, seasonData);
                            await sendSeasonArchiveToLeague(seasonData.league, pdfBuffer);
                            
                            console.log(`✅ Season archive email sent for league: ${league.name}`);
                            successCount++;
                        } catch (leagueError) {
                            console.error(`❌ Error sending season archive email for league ${league.name}:`, leagueError);
                            errorCount++;
                            // Continue with other leagues even if one fails
                        }
                    }
                    
                    console.log(`🏁 Season ${season} archive email processing finished: ${successCount} successful, ${errorCount} errors`);
                } else {
                    // Check how many races are left
                    const RaceResult = require('./models/RaceResult');
                    const allRaces = await RaceResult.find({ season });
                    const completedRaces = allRaces.filter(r => r.status === 'completed').length;
                    const totalRaces = allRaces.length;
                    console.log(`⏳ Season ${season} not yet complete: ${completedRaces}/${totalRaces} races completed`);
                }
            } catch (error) {
                console.error('❌ Error during season archive PDF generation:', error);
            }
        };

        // Schedule season archive PDF generation for December 7th at 20:40 UK time
        // Using cron for reliability (runs daily, but only processes on December 7th)
        // Cron: minute 40, hour 20, day 7, month 12 (December), any day of week
        cron.schedule('40 20 7 12 *', async () => {
            console.log('📧 Running scheduled season archive PDF generation on December 7th at 20:40 UK time...');
            try {
                const currentYear = new Date().getFullYear();
                const today = new Date();
                
                // Verify we're actually on December 7th (cron should handle this, but double-check)
                if (today.getDate() !== 7 || today.getMonth() !== 11) { // Month is 0-indexed, so 11 = December
                    console.log(`⏭️ Skipping - today is not December 7th (current date: ${today.toDateString()})`);
                    return;
                }
                
                await processSeasonArchive(currentYear, 'December 7th at 20:40 UK time (cron)');
            } catch (error) {
                console.error('❌ Error during scheduled season archive generation:', error);
            }
        }, { timezone: 'Europe/London' });

        // Prizes announcement: Sunday 1 March 2026 at 10:00 UK time (one-off campaign)
        cron.schedule('0 10 1 3 *', async () => {
            const today = new Date();
            if (today.getDate() !== 1 || today.getMonth() !== 2 || today.getFullYear() !== 2026) return;
            console.log('📧 Running prizes announcement emails (1 March 2026 10:00 UK)...');
            try {
                const result = await sendPrizesAnnouncementEmails();
                console.log(`✅ Prizes announcement: ${result.sent} sent, ${result.failed} failed`);
            } catch (error) {
                console.error('❌ Error during prizes announcement:', error);
            }
        }, { timezone: 'Europe/London' });
        console.log('📧 Prizes announcement email scheduled for 1 March at 10:00 UK time');
        
        console.log('📧 Season archive email scheduled via cron for December 7th at 20:40 UK time');

        // One-off catch-up: the 7 December 2026 send did not go out.
        // Do not repeat this in later years; 7 December remains the only annual send.
        cron.schedule('0 8 8 12 *', async () => {
            const londonYear = new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Europe/London',
                year: 'numeric'
            }).format(new Date());
            if (londonYear !== '2026') return;

            console.log('📧 Running one-off season archive send for 8 December 2026 at 08:00 UK time...');
            try {
                await processSeasonArchive(2026, '8 December 2026 at 08:00 UK time');
            } catch (error) {
                console.error('❌ Error during 8 December 2026 season archive send:', error);
            }
        }, { timezone: 'Europe/London' });
        console.log('📧 One-off season archive email scheduled for 8 December 2026 at 08:00 UK time');

        // Schedule one-time slug discovery for 12:30 GMT
        const now = new Date();
        const targetTime = new Date();
        targetTime.setUTCHours(12, 30, 0, 0); // 12:30 GMT
        
        // If 12:30 GMT has already passed today, schedule for tomorrow
        if (targetTime <= now) {
            targetTime.setUTCDate(targetTime.getUTCDate() + 1);
        }
        
        const timeUntilSlugDiscovery = targetTime.getTime() - now.getTime();
        console.log(`⏰ Scheduling one-time slug discovery for ${targetTime.toUTCString()} (${Math.round(timeUntilSlugDiscovery / 1000 / 60)} minutes from now)...`);
        
        setTimeout(async () => {
            try {
                console.log('🔍 Running scheduled slug discovery at 12:30 GMT...');
                const currentYear = new Date().getFullYear();
                await discoverMotorsportSlugs(currentYear);
                console.log('✅ Scheduled slug discovery completed successfully');
            } catch (error) {
                console.error('❌ Error during scheduled slug discovery:', error);
            }
        }, timeUntilSlugDiscovery);
        
        // Run scraper immediately since it's past 19:05
        console.log('🏎 Running immediate Dutch GP scraper since scheduled time has passed...');
        setTimeout(async () => {
            try {
                await runScraper();
                console.log('✅ Immediate Dutch GP scraper completed successfully');
            } catch (error) {
                console.error('❌ Error during immediate Dutch GP scraper:', error);
                console.log('🔄 Will retry in 5 minutes...');
                
                // Retry after 5 minutes
                setTimeout(async () => {
                    try {
                        console.log('🔄 Retrying Dutch GP scraper...');
                        await runScraper();
                        console.log('✅ Retry successful!');
                    } catch (retryError) {
                        console.error('❌ Retry failed:', retryError);
                    }
                }, 5 * 60 * 1000);
            }
        }, 10000); // Run after 10 seconds
        
        // Schedule scraper to run in 20 minutes for debugging
        const runTime = new Date(now.getTime() + 20 * 60 * 1000); // 20 minutes from now
        console.log(`⏰ Scheduling scraper to run in 20 minutes at ${runTime.toISOString()} for debugging...`);
        setTimeout(async () => {
            try {
                console.log('🔍 Running scheduled scraper (20-minute debug run)...');
                await runScraper();
                console.log('✅ Scheduled scraper completed successfully');
            } catch (error) {
                console.error('❌ Error during scheduled scraper:', error);
            }
        }, 20 * 60 * 1000); // 20 minutes
        
        console.log('✅ Server initialization complete');
    } catch (error) {
        console.error('❌ Error during startup:', error);
    }
}); 