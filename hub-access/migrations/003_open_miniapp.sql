-- Open the Miniapp module to members as beta (it was 'planned').
-- Before this, only hub owners and admins can open it (preview). Members still need a level on 'miniapp'.
update hub_modules set status = 'beta' where id = 'miniapp' and status = 'planned';
